import { Injectable } from '@nestjs/common';
import { OnEvent, OnJob } from 'src/decorators.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetVisibility, DatabaseLock, ImmichWorker, JobName, JobStatus, QueueName } from 'src/enum.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { ModelTask } from 'src/repositories/machine-learning.repository.js';
import { RecordedFile } from 'src/repositories/storage-backend.repository.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobOf } from 'src/types.js';
import { batched, getCLIPModelInfo, isSmartSearchEnabled } from 'src/utils/misc.js';
import { isRebuilding } from 'src/utils/ml-models.js';
import { getPhotoCategories, hasPhotoCategories } from 'src/utils/photo-categories.js';
import { SMART_SEARCH_BANK } from 'src/utils/smart-search-bank.js';

/** The photos whose bias is worked out at once */
const BIAS_BATCH_SIZE = 1000;
/** The photos whose categories are told at once (their embeddings read) */
const CATEGORIES_BATCH_SIZE = 500;

@Injectable()
export class SmartInfoService extends BaseService {
  @OnEvent({ name: 'ConfigInit', workers: [ImmichWorker.Microservices] })
  async onConfigInit({ newConfig }: ArgOf<'ConfigInit'>) {
    await this.init(newConfig);
    await this.queueBias(newConfig);
  }

  @OnEvent({ name: 'ConfigUpdate', workers: [ImmichWorker.Microservices], server: true })
  async onConfigUpdate({ newConfig }: ArgOf<'ConfigUpdate'>) {
    await this.init(newConfig);
    await this.queueBias(newConfig);
  }

  /** The bank of the model and the bias of the photos without one (see handleBias), if there is any to make */
  private async queueBias(config: SystemConfig) {
    if (isSmartSearchEnabled(config.machineLearning)) {
      await this.jobRepository.queue({ name: JobName.SmartSearchBias });
    }
  }

  /**
  Makes the embeddings of the bank of words (SMART_SEARCH_BANK) by the model smart search uses, those it has none of
  (once for each model: a few hundred texts), then works out the bias of the photos without one, in batches (see
  SmartSearchTable.bias): those that were made before the bank was, or before the model changed
  */
  @OnJob({ name: JobName.SmartSearchBias, queue: QueueName.SmartSearch })
  async handleBias(): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    const model = await this.getSearchedModel(machineLearning);
    const kept = new Set(await this.searchRepository.getBankWords(model));
    const missing = SMART_SEARCH_BANK.filter(({ word }) => !kept.has(word));
    if (missing.length > 0) {
      this.logger.log(`Making the bank of ${missing.length} words of model ${model} for the bias of photos`);
    }
    for (const { word, language } of missing) {
      const embedding = await this.machineLearningRepository.encodeText(word, { modelName: model, language });
      await this.searchRepository.addBankWord(model, word, embedding);
    }

    let done = 0;
    for (;;) {
      const assetIds = await this.searchRepository.getWithoutBias(BIAS_BATCH_SIZE);
      if (assetIds.length === 0) {
        break;
      }
      await this.searchRepository.setBias(model, assetIds);
      // (a photo whose bias stays null, as of another dimension while it changes, is not worked out again here)
      const left = await this.searchRepository.getWithoutBias(BIAS_BATCH_SIZE);
      done += assetIds.length;
      if (left.length > 0 && left.every((id) => assetIds.includes(id))) {
        break;
      }
    }
    if (done > 0) {
      this.logger.log(`Worked out the bias of ${done} photos for model ${model}`);
    }

    await this.fillCategories(model);
    return JobStatus.Success;
  }

  /**
  The categories of the photos without them (see PHOTO_CATEGORIES), from their embeddings, in batches: those made
  before, or before the model changed; none for a model without heads
  */
  private async fillCategories(model: string) {
    if (!hasPhotoCategories(model)) {
      return;
    }
    let done = 0;
    for (;;) {
      const rows = await this.searchRepository.getWithoutCategories(CATEGORIES_BATCH_SIZE);
      if (rows.length === 0) {
        break;
      }
      // (an embedding the heads cannot read, as of another size while the model changes, gets none, not again)
      await this.searchRepository.setCategories(
        rows.map(({ assetId, embedding }) => ({
          assetId,
          ...(getPhotoCategories(model, embedding) ?? { categories: [], sureCategories: [] }),
        })),
      );
      done += rows.length;
    }
    if (done > 0) {
      this.logger.log(`Told the categories of ${done} photos for model ${model}`);
    }
  }

  /** The model of the embeddings that are searched (another than the configured one while a rebuild runs) */
  private async getSearchedModel(machineLearning: SystemConfig['machineLearning']) {
    const { active } = await this.machineLearningModels.getState(ModelTask.SEARCH, machineLearning);
    return active?.name ?? machineLearning.clip.modelName;
  }

  @OnEvent({ name: 'ConfigValidate' })
  onConfigValidate({ newConfig }: ArgOf<'ConfigValidate'>) {
    try {
      getCLIPModelInfo(newConfig.machineLearning.clip.modelName);
    } catch {
      throw new Error(
        `Unknown CLIP model: ${newConfig.machineLearning.clip.modelName}. Please check the model name for typos and confirm this is a supported model.`,
      );
    }
  }

  /**
  Keeps the column of the embeddings that are searched at the dimension of their model. Upstream deleted every
  embedding when the model changed; here a rebuild makes the new ones in the background and switches to them at
  once (see `MachineLearningModelService`), so only a column that does not fit its model is changed (and emptied).
  */
  private async init(newConfig: SystemConfig) {
    if (!isSmartSearchEnabled(newConfig.machineLearning)) {
      return;
    }

    await this.databaseRepository.withLock(DatabaseLock.CLIPDimSize, async () => {
      const { active } = await this.machineLearningModels.getState(ModelTask.SEARCH, newConfig.machineLearning);
      const modelName = active?.name ?? newConfig.machineLearning.clip.modelName;
      const { dimSize } = getCLIPModelInfo(modelName);
      const dbDimSize = await this.databaseRepository.getDimensionSize('smart_search');
      this.logger.verbose(`Current database CLIP dimension size is ${dbDimSize}`);
      if (dbDimSize === dimSize) {
        return;
      }

      this.logger.log(`Dimension size of model ${modelName} is ${dimSize}, but database expects ${dbDimSize}.`);
      this.logger.log(`Updating database CLIP dimension size to ${dimSize}.`);
      await this.databaseRepository.setDimensionSize(dimSize);
      this.logger.log(`Successfully updated database CLIP dimension size from ${dbDimSize} to ${dimSize}.`);
    });
  }

  @OnJob({ name: JobName.SmartSearchQueueAll, queue: QueueName.SmartSearch })
  async handleQueueEncodeClip({ force }: JobOf<JobName.SmartSearchQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isSmartSearchEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    if (force) {
      const { dimSize } = getCLIPModelInfo(machineLearning.clip.modelName);
      // in addition to deleting embeddings, update the dimension size in case it failed earlier
      await this.databaseRepository.setDimensionSize(dimSize);
      // made again at once with the model they are made with: what a rebuild would have switched to
      await this.machineLearningModels.setActive(ModelTask.SEARCH, machineLearning);
    }

    for await (const assets of batched(this.assetJobRepository.streamForEncodeClip(force))) {
      await this.jobRepository.queueAll(assets.map((asset) => ({ name: JobName.SmartSearch, data: { id: asset.id } })));
    }
    // (the embeddings made again work out their bias as they are made; the bank of a new model first)
    await this.jobRepository.queue({ name: JobName.SmartSearchBias });

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.SmartSearch, queue: QueueName.SmartSearch })
  async handleEncodeClip({ id }: JobOf<JobName.SmartSearch>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: true });
    if (!isSmartSearchEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    const asset = await this.assetJobRepository.getForClipEncoding(id);
    const previewFile = asset?.files.find((file) => file.isEdited) ?? asset?.files[0];
    if (!asset || !previewFile) {
      return JobStatus.Failed;
    }

    if (asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    const { embedding, model } = await this.encodePreview(previewFile, machineLearning.clip);
    const observed = await this.machineLearningModels.observe(ModelTask.SEARCH, model, machineLearning);
    if (!observed.keep) {
      return observed.conflict ? JobStatus.Failed : JobStatus.Skipped;
    }

    if (this.databaseRepository.isBusy(DatabaseLock.CLIPDimSize)) {
      this.logger.verbose(`Waiting for CLIP dimension size to be updated`);
      await this.databaseRepository.wait(DatabaseLock.CLIPDimSize);
    }

    const newConfig = await this.getConfig({ withCache: true });
    if (machineLearning.clip.modelName !== newConfig.machineLearning.clip.modelName) {
      // Skip the job if the model has changed since the embedding was generated.
      return JobStatus.Skipped;
    }

    // as it is now: a switch may have happened while this waited
    const state = await this.machineLearningModels.getState(ModelTask.SEARCH, machineLearning);
    const { modelId } = observed;
    if (!isRebuilding(state) || !state.active) {
      await this.searchRepository.upsert(asset.id, embedding, state.active?.name ?? machineLearning.clip.modelName);
      return JobStatus.Success;
    }

    // what is searched holds the embeddings of another model until every photo has one of this model
    await this.machineLearningModelRepository.upsertRebuildEmbedding(asset.id, modelId, embedding);
    if (!(await this.searchRepository.getEmbedding(asset.id))) {
      // a new photo is found by searches before the switch too
      const searched = await this.encodePreview(previewFile, {
        ...machineLearning.clip,
        modelName: state.active.name,
      });
      const searchedModel = await this.machineLearningModelRepository.create({
        task: ModelTask.SEARCH,
        ...searched.model,
      });
      if (
        await this.machineLearningModels.isCompatible(
          { name: searched.model.name, modelId: searchedModel.id },
          state.active,
        )
      ) {
        await this.searchRepository.upsert(asset.id, searched.embedding, state.active.name);
      }
    }

    return JobStatus.Success;
  }

  /** Holds the preview only while it is encoded, not while waiting for the database */
  private async encodePreview(file: RecordedFile, config: SystemConfig['machineLearning']['clip']) {
    await using preview = await this.storageBackendRepository.lease(file);
    return this.machineLearningRepository.encodeImage(preview.path, config);
  }
}
