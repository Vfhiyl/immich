import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults } from 'src/dtos/config.dto.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository, ModelTask } from 'src/repositories/machine-learning.repository.js';
import {
  JobRetryLater,
  MachineLearningModelOutOfMemoryError,
  MachineLearningOutOfMemoryError,
  isEnvironmentFailure,
  withJobRetryData,
} from 'src/utils/job-retry.js';
import { localAdmission } from 'src/utils/memory-admission.js';
import * as serverResources from 'src/utils/server-resources.js';

const answer = { [ModelTask.SEARCH]: '[0.1]', imageHeight: 1, imageWidth: 1 };
const requestIdOf = (init: RequestInit) => (init.headers as Record<string, string>)['X-Immich-Request'];

describe(MachineLearningRepository.name, () => {
  let sut: MachineLearningRepository;
  let folder: string;
  let image: string;
  const fetch = vitest.fn();

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'immich-ml-'));
    image = join(folder, 'preview.jpg');
    await writeFile(image, 'jpeg');
    vitest.stubGlobal('fetch', fetch);
    fetch.mockReset();
    // a service that answers, and tells no resources (as upstream's)
    fetch.mockImplementation((url: URL) =>
      Promise.resolve(
        url.pathname === '/resources' ? new Response('Not Found', { status: 404 }) : Response.json(answer),
      ),
    );
    sut = new MachineLearningRepository({
      setContext: () => {},
      log: () => {},
      warn: () => {},
    } as unknown as LoggingRepository);
    sut.setup({
      ...defaults.machineLearning,
      availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
    });
  });

  const predictions = () => fetch.mock.calls.filter(([url]) => (url as URL).pathname === '/predict');
  const MiB = 1024 * 1024;
  // a service of 4 GiB, 3 of them free, on another machine
  const resources = (fields: Record<string, unknown> = {}) => ({
    memory: { used: 1024 * MiB, limit: 4096 * MiB, source: 'cgroup2' },
    pressure: null,
    swap: 0,
    cores: 2,
    bootId: 'another machine',
    deaths: [],
    ...fields,
  });
  // the service answers /resources with what `tell` gives, and /predict with what `predict` does
  const service = (predict: (init: RequestInit) => Promise<Response>, tell: () => unknown = () => resources()) =>
    fetch.mockImplementation((url: URL, init: RequestInit) =>
      url.pathname === '/resources' ? Promise.resolve(Response.json(tell())) : predict(init),
    );

  afterEach(async () => {
    vitest.unstubAllGlobals();
    await rm(folder, { recursive: true, force: true });
  });

  it('should hold requests for photos until released, and not those for text', async () => {
    sut.hold();

    const photo = sut.encodeImage(image, defaults.machineLearning.clip);
    await expect(sut.encodeText('a dog', { modelName: 'ViT-B-32__openai' })).resolves.toBe('[0.1]');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(predictions()).toHaveLength(1);

    sut.release();
    await expect(photo).resolves.toMatchObject({ embedding: '[0.1]' });
    expect(predictions()).toHaveLength(2);
  });

  it('should tell the resources of a service, and nothing when it has no such route or does not answer', async () => {
    const resources = { memory: { used: 1, limit: 2, source: 'cgroup2' }, pressure: null };
    fetch.mockResolvedValueOnce(Response.json(resources));
    await expect(sut.getResources('http://ml:3003')).resolves.toEqual(resources);

    fetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await expect(sut.getResources('http://ml:3003')).resolves.toBeNull();

    fetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(sut.getResources('http://ml:3003')).resolves.toBeNull();
    await expect(sut.ping('http://ml:3003')).resolves.toBe(true);
  });

  describe('when the service runs out of memory', () => {
    it('should tell a photo that the service killed for memory as it ran it alone', async () => {
      let sent: string | undefined;
      service(
        (init) => {
          sent = requestIdOf(init);
          return Promise.reject(new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }));
        },
        () => resources({ deaths: sent ? [{ at: 1, requests: [sent], outOfMemory: true }] : [] }),
      );

      const request = sut.encodeImage(image, defaults.machineLearning.clip);

      await expect(request).rejects.toBeInstanceOf(MachineLearningOutOfMemoryError);
      expect(sent).toMatch(/^[\da-f-]{36}$/);
    });

    it('should run a job again alone when the service was killed for memory running it with others', async () => {
      let sent: string | undefined;
      service(
        (init) => {
          sent = requestIdOf(init);
          return Promise.reject(new TypeError('fetch failed'));
        },
        () => resources({ deaths: sent ? [{ at: 1, requests: [sent, 'another'], outOfMemory: true }] : [] }),
      );

      const first = withJobRetryData({}, () => sut.encodeImage(image, defaults.machineLearning.clip));
      await expect(first).rejects.toBeInstanceOf(JobRetryLater);
      await expect(first).rejects.toMatchObject({ data: { machineLearningAlone: true } });

      // alone, and killed again: it is the photo
      const alone = withJobRetryData({ machineLearningAlone: true }, () =>
        sut.encodeImage(image, defaults.machineLearning.clip),
      );
      await expect(alone).rejects.toBeInstanceOf(MachineLearningOutOfMemoryError);
    });

    it('should tell memory that ran out in the service without ending it', async () => {
      service(() =>
        Promise.resolve(
          Response.json(
            { detail: { message: 'Failed to allocate memory for 3 GB', outOfMemory: true } },
            { status: 500 },
          ),
        ),
      );

      await expect(sut.encodeImage(image, defaults.machineLearning.clip)).rejects.toThrow(
        'The machine learning service ran out of memory: Failed to allocate memory for 3 GB',
      );
    });

    it('should take memory that ran out loading a model for the machine, not the photo', async () => {
      let sent: string | undefined;
      service(
        (init) => {
          sent = requestIdOf(init);
          return Promise.reject(new TypeError('fetch failed'));
        },
        () =>
          resources({
            deaths: sent ? [{ at: 1, requests: [sent], outOfMemory: true, loading: 'ViT-B-16-SigLIP2__webli' }] : [],
          }),
      );
      const killed = sut.encodeImage(image, defaults.machineLearning.clip);
      await expect(killed).rejects.toBeInstanceOf(MachineLearningModelOutOfMemoryError);
      await expect(killed).rejects.toThrow('loading the model ViT-B-16-SigLIP2__webli');

      service(() =>
        Promise.resolve(
          Response.json(
            { detail: { message: 'Preparing was killed', outOfMemory: true, loading: 'ViT-B-16-SigLIP2__webli' } },
            { status: 500 },
          ),
        ),
      );
      const refused = sut.encodeImage(image, defaults.machineLearning.clip);
      await expect(refused).rejects.toBeInstanceOf(MachineLearningModelOutOfMemoryError);
      // the job runs again later, not on the photo
      expect(isEnvironmentFailure(await refused.catch((error: Error) => error))).toBe(true);
    });

    it('should take a worker that died otherwise for the service being away', async () => {
      let sent: string | undefined;
      service(
        (init) => {
          sent = requestIdOf(init);
          return Promise.reject(new TypeError('fetch failed'));
        },
        () => resources({ deaths: sent ? [{ at: 1, requests: [sent], outOfMemory: false }] : [] }),
      );

      await expect(sut.encodeImage(image, defaults.machineLearning.clip)).rejects.toThrow('failed for all URLs');
    });
  });

  it('should not wait long for the death of a worker of a service that is away', async () => {
    fetch.mockImplementation(() => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })));
    const started = Date.now();

    await expect(sut.encodeImage(image, defaults.machineLearning.clip)).rejects.toThrow('failed for all URLs');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  describe('admitting requests for photos', () => {
    it('should admit them with the heavy work of the server when the service runs on its machine', async () => {
      vitest.spyOn(serverResources, 'readBootId').mockResolvedValue('this machine');
      const acquire = vitest.spyOn(localAdmission, 'acquire');
      service(
        () => Promise.resolve(Response.json(answer)),
        () => resources({ bootId: 'this machine' }),
      );

      await sut.encodeImage(image, defaults.machineLearning.clip);

      expect(acquire).toHaveBeenCalledTimes(1);
      // a photo of unknown size: as large as a preview may be
      expect(acquire.mock.calls[0][0]).toBeGreaterThan(16 * MiB);
    });

    it('should run a request alone when it has to, and as many at once as the cores of another machine', async () => {
      vitest.spyOn(serverResources, 'readBootId').mockResolvedValue('this machine');
      const pending: Array<() => void> = [];
      service(
        () =>
          new Promise((resolve) => {
            pending.push(() => resolve(Response.json(answer)));
          }),
      );

      const requests = [1, 2, 3].map(() => sut.encodeImage(image, defaults.machineLearning.clip));
      await new Promise((resolve) => setTimeout(resolve, 50));
      // 2 cores
      expect(predictions()).toHaveLength(2);

      const alone = withJobRetryData({ machineLearningAlone: true }, () =>
        sut.encodeImage(image, defaults.machineLearning.clip),
      );
      for (const done of pending.splice(0)) {
        done();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      // the third, then the one alone once nothing else runs
      expect(predictions()).toHaveLength(3);
      for (const done of pending.splice(0)) done();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(predictions()).toHaveLength(4);
      for (const done of pending.splice(0)) done();
      await Promise.all([...requests, alone]);
    });
  });
});
