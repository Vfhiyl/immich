import { Injectable } from '@nestjs/common';
import { Duration } from 'luxon';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { MachineLearningConfig } from 'src/dtos/config.dto.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  JobRetryLater,
  MachineLearningModelOutOfMemoryError,
  MachineLearningOutOfMemoryError,
  MachineLearningUnavailableError,
  getJobRetryData,
} from 'src/utils/job-retry.js';
import { AdmissionPriority, MemoryAdmission, admitHeavyWork, localAdmission } from 'src/utils/memory-admission.js';
import { MachineLearningWork, estimateMachineLearning } from 'src/utils/memory-estimate.js';
import type { ResourceSample } from 'src/utils/ml-backoff.js';
import type { ReportedModel } from 'src/utils/ml-models.js';
import { readBootId } from 'src/utils/server-resources.js';

export interface BoundingBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export enum ModelTask {
  FACIAL_RECOGNITION = 'facial-recognition',
  SEARCH = 'clip',
  OCR = 'ocr',
}

export enum ModelType {
  DETECTION = 'detection',
  PIPELINE = 'pipeline',
  RECOGNITION = 'recognition',
  TEXTUAL = 'textual',
  VISUAL = 'visual',
  OCR = 'ocr',
}

export type ModelPayload = { imagePath: string } | { text: string };

type ModelOptions = { modelName: string };

export type FaceDetectionOptions = ModelOptions & { minScore: number };
export type OcrOptions = ModelOptions & {
  minDetectionScore: number;
  minRecognitionScore: number;
  maxResolution: number;
};
/** The models that made an answer, by task and type (`machine-learning/immich_ml/main.py`); not in upstream's */
type ModelsResponse = {
  models?: Partial<Record<string, Partial<Record<string, { name: string; fingerprint: string; format: string }>>>>;
};
type VisualResponse = { imageHeight: number; imageWidth: number } & ModelsResponse;
export type ClipVisualRequest = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: ModelOptions } };
export type ClipVisualResponse = { [ModelTask.SEARCH]: string } & VisualResponse;

export type ClipTextualRequest = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: ModelOptions } };
export type ClipTextualResponse = { [ModelTask.SEARCH]: string } & ModelsResponse;

export type OCR = {
  text: string[];
  box: number[];
  boxScore: number[];
  textScore: number[];
};

export type OcrRequest = {
  [ModelTask.OCR]: {
    [ModelType.DETECTION]: ModelOptions & { options: { minScore: number; maxResolution: number } };
    [ModelType.RECOGNITION]: ModelOptions & { options: { minScore: number } };
  };
};
export type OcrResponse = { [ModelTask.OCR]: OCR } & VisualResponse;

export type FacialRecognitionRequest = {
  [ModelTask.FACIAL_RECOGNITION]: {
    [ModelType.DETECTION]: ModelOptions & { options: { minScore: number } };
    [ModelType.RECOGNITION]: ModelOptions;
  };
};

export interface Face {
  boundingBox: BoundingBox;
  embedding: string;
  score: number;
}

export type FacialRecognitionResponse = { [ModelTask.FACIAL_RECOGNITION]: Face[] } & VisualResponse;
/**
The model of a task that made an answer: the files of all its models (detection and recognition) in one
fingerprint, none when the service does not tell them (upstream's)
*/
export const getReportedModel = (response: ModelsResponse, task: ModelTask, name: string): ReportedModel => {
  const models = Object.entries(response.models?.[task] ?? {}).toSorted(([a], [b]) => a.localeCompare(b));
  if (models.length === 0 || models.some(([, model]) => !model?.fingerprint)) {
    return { name, fingerprint: null, format: null };
  }
  const fingerprints = [...new Set(models.map(([, model]) => model!.fingerprint))];
  const formats = [...new Set(models.map(([, model]) => model!.format))];
  return {
    name,
    fingerprint:
      fingerprints.length === 1
        ? fingerprints[0]
        : models.map(([type, model]) => `${type}:${model!.fingerprint}`).join('+'),
    format: formats.join('+'),
  };
};

export type MachineLearningRequest = ClipVisualRequest | ClipTextualRequest | FacialRecognitionRequest | OcrRequest;
export type TextEncodingOptions = ModelOptions & { language?: string };

/** How long what a service told of its resources is taken as it is, for the requests that wait for them */
const RESOURCES_FRESH_MS = 2000;
/** How long the server looks for the death of a worker after a request to it broke off */
const DEATH_WAIT_MS = 15_000;
/** When a job whose request ran out of memory with others runs again, alone */
const OUT_OF_MEMORY_RETRY_MS = 10_000;

/** What a request does to a photo, and the memory it takes (see estimateMachineLearning) */
type Work = { kind: MachineLearningWork; bytes: number };

/** What the request for the photo at `path` does, by its task, and by the size of the photo (a header read only) */
const getWork = async (path: string, config: MachineLearningRequest): Promise<Work | undefined> => {
  const kind: MachineLearningWork | undefined =
    ModelTask.OCR in config
      ? 'ocr'
      : ModelTask.FACIAL_RECOGNITION in config
        ? 'faces'
        : ModelTask.SEARCH in config
          ? 'clip'
          : undefined;
  if (!kind) {
    return;
  }
  const { width, height } = await sharp(path, { limitInputPixels: false, unlimited: true })
    .metadata()
    .catch(() => ({ width: undefined, height: undefined }));
  const resolution =
    ModelTask.OCR in config ? config[ModelTask.OCR][ModelType.DETECTION].options.maxResolution : undefined;
  // unknown: as large as a preview may be (16 MP)
  const size = width && height ? { width, height } : { width: 4000, height: 4000 };
  return { kind, bytes: estimateMachineLearning(kind, size, resolution) };
};

/** The detail of a failed answer of the service, as FastAPI sends it ({ detail }), when it is an object */
const readErrorDetail = async (response: Response) => {
  try {
    const { detail } = (await response.json()) as {
      detail?: string | { message?: string; outOfMemory?: boolean; loading?: string };
    };
    return typeof detail === 'object' ? detail : undefined;
  } catch {
    return;
  }
};

@Injectable()
export class MachineLearningRepository {
  private healthyMap: Record<string, boolean> = {};
  private interval?: ReturnType<typeof setInterval>;
  private _config?: MachineLearningConfig;
  /** While memory is short: what requests for photos wait for (see `MachineLearningBackoffService`) */
  private held?: { promise: Promise<void>; release: () => void };
  /** The heavy work admitted to services on other machines, each by its memory and cores (see admissionFor) */
  private admissions = new Map<string, MemoryAdmission>();
  /** What each service told of its resources lately (see getRecentResources) */
  private resources = new Map<string, { at: number; sample: Promise<ResourceSample | null> }>();

  private get config(): MachineLearningConfig {
    if (!this._config) {
      throw new Error('Machine learning repository not been setup');
    }

    return this._config;
  }

  constructor(private logger: LoggingRepository) {
    this.logger.setContext(MachineLearningRepository.name);
  }

  setup(config: MachineLearningConfig) {
    this._config = config;
    this.teardown();

    // delete old servers
    for (const url of Object.keys(this.healthyMap)) {
      if (!config.urls.includes(url)) {
        delete this.healthyMap[url];
      }
    }

    if (!config.enabled || !config.availabilityChecks.enabled) {
      return;
    }

    this.tick();
    this.interval = setInterval(
      () => this.tick(),
      Duration.fromObject({ milliseconds: config.availabilityChecks.interval }).as('milliseconds'),
    );
  }

  teardown() {
    if (this.interval) {
      clearInterval(this.interval);
    }
  }

  private tick() {
    for (const url of this.config.urls) {
      void this.check(url);
    }
  }

  private async check(url: string) {
    let isHealthy = false;
    try {
      const response = await fetch(new URL('ping', url), {
        signal: AbortSignal.timeout(this.config.availabilityChecks.timeout),
      });
      if (response.ok) {
        isHealthy = true;
      }
    } catch {
      // nothing to do here
    }

    this.setHealthy(url, isHealthy);
  }

  private setHealthy(url: string, healthy: boolean) {
    if (this.healthyMap[url] !== healthy) {
      this.logger.log(`Machine learning server became ${healthy ? 'healthy' : 'unhealthy'} (${url}).`);
    }

    this.healthyMap[url] = healthy;
  }

  private isHealthy(url: string) {
    if (!this.config.availabilityChecks.enabled) {
      return true;
    }

    return this.healthyMap[url];
  }

  /** Makes requests for photos wait, from now until `release` (requests for text, of searches, go on) */
  hold() {
    if (this.held) {
      return;
    }

    let release!: () => void;
    const promise = new Promise<void>((resolve) => (release = resolve));
    this.held = { promise, release };
  }

  release() {
    this.held?.release();
    this.held = undefined;
  }

  private async predict<T>(payload: ModelPayload, config: MachineLearningRequest): Promise<T> {
    if ('imagePath' in payload && this.held) {
      await this.held.promise;
    }
    const formData = await this.getFormData(payload, config);
    const work = 'imagePath' in payload ? await getWork(payload.imagePath, config) : undefined;

    for (const url of [
      // try healthy servers first
      ...this.config.urls.filter((url) => this.isHealthy(url)),
      ...this.config.urls.filter((url) => !this.isHealthy(url)),
    ]) {
      // the photo waits for the memory and a core of the machine the service runs on, as the server's heavy work does
      await using _admitted = work ? await this.admit(url, work) : undefined;
      // the service tells what a worker was running if it dies (machine-learning/immich_ml/deaths.py)
      const requestId = randomUUID();
      try {
        const response = await fetch(new URL('predict', url), {
          method: 'POST',
          body: formData,
          headers: { 'X-Immich-Request': requestId },
        });
        if (response.ok) {
          this.setHealthy(url, true);
          return response.json();
        }

        const detail = await readErrorDetail(response);
        if (detail?.outOfMemory && detail.loading) {
          throw new MachineLearningModelOutOfMemoryError(
            `The machine learning service ran out of memory loading the model ${detail.loading}: ${detail.message}`,
          );
        }
        if (detail?.outOfMemory) {
          this.ranOutOfMemory(`The machine learning service ran out of memory: ${detail.message}`);
        }
        this.logger.warn(
          `Machine learning request to "${url}" failed with status ${response.status}: ${response.statusText}`,
        );
      } catch (error: Error | unknown) {
        if (
          error instanceof MachineLearningOutOfMemoryError ||
          error instanceof MachineLearningModelOutOfMemoryError ||
          error instanceof JobRetryLater
        ) {
          throw error;
        }
        const death = 'imagePath' in payload ? await this.findDeath(url, requestId) : undefined;
        if (death?.outOfMemory && death.loading) {
          throw new MachineLearningModelOutOfMemoryError(
            `The machine learning service was killed as memory ran out, loading the model ${death.loading}`,
          );
        }
        if (death?.outOfMemory) {
          this.ranOutOfMemory(
            `The machine learning service was killed as memory ran out, running this photo${death.requests.length > 1 ? ` with ${death.requests.length - 1} other(s)` : ''}`,
            death.requests.length,
          );
        }
        this.logger.warn(`Machine learning request to "${url}" failed`, error);
      }

      this.setHealthy(url, false);
    }

    throw new MachineLearningUnavailableError(
      `Machine learning request '${JSON.stringify(config)}' failed for all URLs`,
    );
  }

  /**
  A request ran out of memory: a failure of its photo when it ran alone (it needs more than there is), or else, in a
  job, the job runs again alone (see JobRetryData.machineLearningAlone), to tell whether it was the one
  */
  private ranOutOfMemory(message: string, running = 1): never {
    const job = getJobRetryData();
    if (running > 1 && job && !job.machineLearningAlone) {
      throw new JobRetryLater(`${message}: it runs again alone`, OUT_OF_MEMORY_RETRY_MS, {
        machineLearningAlone: true,
      });
    }
    throw new MachineLearningOutOfMemoryError(message);
  }

  /**
  Waits until the request for `work` may run: with the heavy work of this process when the service runs on this
  machine, else by the memory and cores the service tells; not at all when it does not tell them (upstream's). A job
  to run alone waits until nothing else runs
  */
  private async admit(url: string, work: Work): Promise<AsyncDisposable | undefined> {
    const admission = await this.admissionFor(url);
    if (!admission) {
      return;
    }
    const bytes = getJobRetryData()?.machineLearningAlone ? Number.MAX_SAFE_INTEGER : work.bytes;
    return admitHeavyWork(admission, bytes, AdmissionPriority.Background);
  }

  private async admissionFor(url: string): Promise<MemoryAdmission | undefined> {
    const sample = await this.getRecentResources(url);
    if (!sample?.memory) {
      return;
    }
    if (sample.bootId && sample.bootId === (await readBootId())) {
      return localAdmission;
    }
    let admission = this.admissions.get(url);
    if (!admission) {
      admission = new MemoryAdmission(
        async () => {
          const recent = await this.getRecentResources(url);
          return recent?.memory ? recent.memory.limit - recent.memory.used + (recent.swap ?? 0) : 0;
        },
        async () => {
          const recent = await this.getRecentResources(url);
          // one that does not tell its cores is not held to them
          return recent?.cores ?? Infinity;
        },
      );
      this.admissions.set(url, admission);
    }
    return admission;
  }

  /** What `url` told of its resources in the last few seconds, else now */
  private getRecentResources(url: string) {
    const recent = this.resources.get(url);
    if (recent && Date.now() - recent.at < RESOURCES_FRESH_MS) {
      return recent.sample;
    }
    const sample = this.getResources(url);
    this.resources.set(url, { at: Date.now(), sample });
    return sample;
  }

  /**
  The death of the worker that ran `requestId`, if it died: the service tells it once its master took notice and a new
  worker answers (a few seconds)
  */
  private async findDeath(url: string, requestId: string) {
    const until = Date.now() + DEATH_WAIT_MS;
    let unanswered = 0;
    while (Date.now() < until) {
      const sample = await this.getResources(url);
      const death = sample?.deaths?.find(({ requests }) => requests.includes(requestId));
      if (death) {
        return death;
      }
      // a service that answers without telling deaths (upstream's) did not keep them; one that is away is away
      if ((sample && sample.deaths === undefined) || (sample === null && ++unanswered >= 3)) {
        return;
      }
      if (sample) {
        unanswered = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  async ping(url: string): Promise<boolean> {
    try {
      const response = await fetch(new URL('ping', url), {
        signal: AbortSignal.timeout(this.config.availabilityChecks.timeout),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** What a service tells of its memory, null when it does not answer or cannot tell (upstream's has no such route) */
  async getResources(url: string): Promise<ResourceSample | null> {
    try {
      const response = await fetch(new URL('resources', url), {
        signal: AbortSignal.timeout(this.config.availabilityChecks.timeout),
      });
      return response.ok ? ((await response.json()) as ResourceSample) : null;
    } catch {
      return null;
    }
  }

  async detectFaces(imagePath: string, { modelName, minScore }: FaceDetectionOptions) {
    const request = {
      [ModelTask.FACIAL_RECOGNITION]: {
        [ModelType.DETECTION]: { modelName, options: { minScore } },
        [ModelType.RECOGNITION]: { modelName },
      },
    };
    const response = await this.predict<FacialRecognitionResponse>({ imagePath }, request);
    return {
      imageHeight: response.imageHeight,
      imageWidth: response.imageWidth,
      faces: response[ModelTask.FACIAL_RECOGNITION],
      model: getReportedModel(response, ModelTask.FACIAL_RECOGNITION, modelName),
    };
  }

  async encodeImage(imagePath: string, { modelName }: MachineLearningConfig['clip']) {
    const request = { [ModelTask.SEARCH]: { [ModelType.VISUAL]: { modelName } } };
    const response = await this.predict<ClipVisualResponse>({ imagePath }, request);
    return { embedding: response[ModelTask.SEARCH], model: getReportedModel(response, ModelTask.SEARCH, modelName) };
  }

  async encodeText(text: string, { language, modelName }: TextEncodingOptions) {
    const request = { [ModelTask.SEARCH]: { [ModelType.TEXTUAL]: { modelName, options: { language } } } };
    const response = await this.predict<ClipTextualResponse>({ text }, request);
    return response[ModelTask.SEARCH];
  }

  async ocr(imagePath: string, { modelName, minDetectionScore, minRecognitionScore, maxResolution }: OcrOptions) {
    const request = {
      [ModelTask.OCR]: {
        [ModelType.DETECTION]: { modelName, options: { minScore: minDetectionScore, maxResolution } },
        [ModelType.RECOGNITION]: { modelName, options: { minScore: minRecognitionScore } },
      },
    };
    const response = await this.predict<OcrResponse>({ imagePath }, request);
    return { ...response[ModelTask.OCR], model: getReportedModel(response, ModelTask.OCR, modelName) };
  }

  private async getFormData(payload: ModelPayload, config: MachineLearningRequest): Promise<FormData> {
    const formData = new FormData();
    formData.append('entries', JSON.stringify(config));

    if ('imagePath' in payload) {
      const fileBuffer = await readFile(payload.imagePath);
      formData.append('image', new Blob([new Uint8Array(fileBuffer)]));
    } else if ('text' in payload) {
      formData.append('text', payload.text);
    } else {
      throw new Error('Invalid input');
    }

    return formData;
  }
}
