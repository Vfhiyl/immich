import { BadRequestException, Injectable } from '@nestjs/common';
import { serverVersion } from 'src/constants.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent } from 'src/decorators.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import { JobCreateDto } from 'src/dtos/job.dto.js';
import { mapNotification } from 'src/dtos/notification.dto.js';
import {
  AssetType,
  AssetVisibility,
  IntegrityReport,
  JobName,
  JobStatus,
  ManualJobName,
  NotificationLevel,
  NotificationType,
  QueueName,
  SystemMetadataKey,
} from 'src/enum.js';
import { ArgsOf } from 'src/repositories/event.repository.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobItem } from 'src/types.js';
import { hexOrBufferToBase64 } from 'src/utils/bytes.js';
import { DISK_RETRY_DELAY_MS } from 'src/utils/disk-admission.js';
import { getTrackedAssetId } from 'src/utils/job-failure.js';
import { classifyJobFailure } from 'src/utils/job-history.js';
import {
  ENVIRONMENT_RETRIES,
  EnvironmentFailure,
  JobRetryLater,
  getEnvironmentRetryDelay,
  getJobRetryData,
  isDiskFull,
  isEnvironmentFailure,
} from 'src/utils/job-retry.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const asJobItem = (dto: JobCreateDto): JobItem => {
  switch (dto.name) {
    case ManualJobName.TagCleanup: {
      return { name: JobName.TagCleanup };
    }

    case ManualJobName.PersonCleanup: {
      return { name: JobName.PersonCleanup };
    }

    case ManualJobName.UserCleanup: {
      return { name: JobName.UserDeleteCheck };
    }

    case ManualJobName.MemoryCleanup: {
      return { name: JobName.MemoryCleanup };
    }

    case ManualJobName.MemoryCreate: {
      return { name: JobName.MemoryGenerate };
    }

    case ManualJobName.BackupDatabase: {
      return { name: JobName.DatabaseBackup };
    }

    case ManualJobName.IntegrityMissingFiles: {
      return { name: JobName.IntegrityMissingFilesQueueAll };
    }

    case ManualJobName.IntegrityUntrackedFiles: {
      return { name: JobName.IntegrityUntrackedFilesQueueAll };
    }

    case ManualJobName.IntegrityChecksumFiles: {
      return { name: JobName.IntegrityChecksumFiles };
    }

    case ManualJobName.IntegrityMissingFilesRefresh: {
      return { name: JobName.IntegrityMissingFilesQueueAll, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityUntrackedFilesRefresh: {
      return { name: JobName.IntegrityUntrackedFilesQueueAll, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityChecksumFilesRefresh: {
      return { name: JobName.IntegrityChecksumFiles, data: { refreshOnly: true } };
    }

    case ManualJobName.IntegrityMissingFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.MissingFile } };
    }

    case ManualJobName.IntegrityUntrackedFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.UntrackedFile } };
    }

    case ManualJobName.IntegrityChecksumFilesDeleteAll: {
      return { name: JobName.IntegrityDeleteReportType, data: { type: IntegrityReport.ChecksumFail } };
    }

    default: {
      throw new BadRequestException('Invalid job name');
    }
  }
};

const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

@Injectable()
export class JobService extends BaseService {
  async create(dto: JobCreateDto): Promise<void> {
    await this.jobRepository.queue(asJobItem(dto));
  }

  @OnEvent({ name: 'JobRun' })
  /**
  Runs a job. A job that throws or returns `failed` fails in its queue too, where the jobs page counts it; a job for a
  file is tracked per asset, from before it starts (should the process stop meanwhile) until it finishes
  */
  async onJobRun(...[queueName, job]: ArgsOf<'JobRun'>) {
    const assetId = getTrackedAssetId(job);
    let failure: Error | undefined;
    try {
      await this.eventRepository.emit('JobStart', queueName, job);
      if (assetId) {
        await this.jobFailureRepository.start(job.name, assetId, serverVersion.toString());
      }
      const response = await this.jobRepository.run(job);
      await this.eventRepository.emit('JobSuccess', { job, response });
      if (response === JobStatus.Failed) {
        failure = new Error(`${job.name} failed, the server log tells why`);
      } else if (assetId) {
        await this.jobFailureRepository.finish(job.name, assetId);
      }
      if (response && typeof response === 'string' && [JobStatus.Success, JobStatus.Skipped].includes(response)) {
        await this.onDone(job);
      }
    } catch (error: Error | any) {
      failure = error instanceof Error ? error : new Error(String(error));
      if (!(failure instanceof JobRetryLater)) {
        failure = this.retryLaterIfEnvironment(queueName, job, failure);
      }
      if (!(failure instanceof JobRetryLater)) {
        await this.eventRepository.emit('JobError', { job, error });
      }
    } finally {
      await this.eventRepository.emit('JobComplete', queueName, job);
    }

    this.recordHistory(queueName, job, failure);

    if (!failure) {
      return;
    }

    if (failure instanceof JobRetryLater || failure instanceof EnvironmentFailure) {
      // not an attempt on its file
      if (assetId) {
        await this.jobFailureRepository.withdraw(job.name, assetId);
      }
      if (failure instanceof JobRetryLater && failure.data.diskWaitingSince !== undefined) {
        await this.alertDiskWait(failure).catch((error) => this.logger.warn(`Could not tell of the disk: ${error}`));
      }
      throw failure;
    }

    if (assetId) {
      await this.jobFailureRepository.fail(job.name, assetId, failure.message);
    }
    throw failure;
  }

  /** Counts how the job ended, for the history of jobs of the admin (put back to wait for memory: not counted) */
  private recordHistory(queueName: QueueName, job: JobItem, failure?: Error) {
    if (!failure) {
      this.jobHistoryRepository.record(queueName, job.name, 'succeeded');
      return;
    }
    if (failure instanceof JobRetryLater) {
      if (failure.data.environmentRetries !== undefined) {
        this.jobHistoryRepository.record(queueName, job.name, 'retried');
      }
      return;
    }
    // the asset (most jobs are for one), or what else the job is for
    const id = (job as { data?: { id?: unknown } }).data?.id;
    this.jobHistoryRepository.record(queueName, job.name, 'failed', {
      error: failure,
      category: classifyJobFailure(failure, failure instanceof EnvironmentFailure),
      assetId: typeof id === 'string' && UUID_PATTERN.test(id) ? id : undefined,
    });
  }

  /**
  A job that failed because of where it ran (see isEnvironmentFailure) is put back for later, a while longer each
  time in a row, and its queue waits that long in this process too, for its other jobs would fail the same; after
  ENVIRONMENT_RETRIES it fails, but not on its file
  */
  private retryLaterIfEnvironment(queueName: QueueName, job: JobItem, error: Error): Error {
    if (!isEnvironmentFailure(error)) {
      return error;
    }
    // the disk full: what this job writes does not fit, what the next writes may (see admitDiskWrite), so its queue
    // goes on; it waits until there is space, however long
    if (isDiskFull(error)) {
      this.logger.warn(`${job.name} could not run (${error.message}), trying again in 10 minutes`);
      return new JobRetryLater(error.message, DISK_RETRY_DELAY_MS, {
        diskWaitingSince: getJobRetryData()?.diskWaitingSince ?? Date.now(),
      });
    }
    const retries = getJobRetryData()?.environmentRetries ?? 0;
    if (retries >= ENVIRONMENT_RETRIES) {
      return new EnvironmentFailure(error);
    }
    const delay = getEnvironmentRetryDelay(retries);
    this.logger.warn(
      `${job.name} could not run (${error.message}), trying again in ${Math.round(delay / 60_000)} minutes`,
    );
    this.jobRepository.holdWorker(queueName, delay);
    return new JobRetryLater(error.message, delay, { environmentRetries: retries + 1 });
  }

  /**
  Tell the admin, once a day at most, that jobs wait for space on the local disk: they wait as long as it takes, and
  only the admin can make space (or store derived files on a storage backend)
  */
  private async alertDiskWait(failure: JobRetryLater, now = new Date()) {
    const alerted = await this.systemMetadataRepository.get(SystemMetadataKey.DiskWaitAlert);
    if (alerted && now.getTime() - Date.parse(alerted.notifiedAt) < DAY_MS) {
      return;
    }
    await this.systemMetadataRepository.set(SystemMetadataKey.DiskWaitAlert, { notifiedAt: now.toISOString() });
    const admin = await this.userRepository.getAdmin();
    if (!admin) {
      return;
    }
    const notification = await this.notificationRepository.create({
      userId: admin.id,
      type: NotificationType.SystemMessage,
      level: NotificationLevel.Warning,
      title: 'Jobs are waiting for disk space',
      description:
        `The local disk of the server (${StorageCore.getMediaLocation()}) has too little space left for some jobs ` +
        `(${failure.message}). They are not failed: they try again every 10 minutes, and the others go on. Make space ` +
        'on it, or store derived files (thumbnails, encoded videos) on a storage backend.',
    });
    this.websocketRepository.clientSend('on_notification', admin.id, mapNotification(notification));
  }

  /** Queue follow up jobs */
  private async onDone(item: JobItem) {
    switch (item.name) {
      case JobName.SidecarCheck: {
        await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: item.data });
        break;
      }

      case JobName.DatabaseBackup: {
        // also on the storage backend for backups, if there is one
        await this.jobRepository.queue({ name: JobName.DatabaseBackupStore });
        break;
      }

      case JobName.SidecarWrite: {
        await this.jobRepository.queue({
          name: JobName.AssetExtractMetadata,
          data: { id: item.data.id, source: 'sidecar-write' },
        });
        break;
      }

      case JobName.StorageTemplateMigrationSingle: {
        if (item.data.source === 'upload' || item.data.source === 'copy') {
          await this.jobRepository.queue({ name: JobName.AssetGenerateThumbnails, data: item.data });
        }
        break;
      }

      case JobName.PersonGenerateThumbnail: {
        const { ownerId, personGroupId } = item.data;
        this.websocketRepository.clientSend('on_person_thumbnail', ownerId, personGroupId);
        break;
      }

      case JobName.AssetEditThumbnailGeneration: {
        const asset = await this.assetRepository.getById(item.data.id);
        const edits = await this.assetEditRepository.getWithSyncInfo(item.data.id);

        if (asset) {
          this.websocketRepository.clientSend('AssetEditReadyV2', asset.ownerId, {
            asset: {
              id: asset.id,
              ownerId: asset.ownerId,
              originalFileName: asset.originalFileName,
              thumbhash: asset.thumbhash ? hexOrBufferToBase64(asset.thumbhash) : null,
              checksum: hexOrBufferToBase64(asset.checksum),
              fileCreatedAt: asset.fileCreatedAt,
              fileModifiedAt: asset.fileModifiedAt,
              createdAt: asset.createdAt,
              localDateTime: asset.localDateTime,
              duration: asset.duration,
              type: asset.type,
              deletedAt: asset.deletedAt,
              isFavorite: asset.isFavorite,
              visibility: asset.visibility,
              livePhotoVideoId: asset.livePhotoVideoId,
              stackId: asset.stackId,
              libraryId: asset.libraryId,
              width: asset.width,
              height: asset.height,
              isEdited: asset.isEdited,
            },
            edit: edits,
          });
        }

        break;
      }

      case JobName.AssetGenerateThumbnails: {
        if (!item.data.notify && item.data.source !== 'upload') {
          break;
        }

        const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([item.data.id]);
        if (!asset) {
          this.logger.warn(`Could not find asset ${item.data.id} after generating thumbnails`);
          break;
        }

        const jobs: JobItem[] = [
          { name: JobName.SmartSearch, data: item.data },
          { name: JobName.AssetDetectFaces, data: item.data },
          { name: JobName.Ocr, data: item.data },
        ];

        if (asset.type === AssetType.Video) {
          jobs.push({ name: JobName.AssetEncodeVideo, data: item.data });
        }

        await this.jobRepository.queueAll(jobs);
        if (asset.visibility === AssetVisibility.Timeline || asset.visibility === AssetVisibility.Archive) {
          this.websocketRepository.clientSend('on_upload_success', asset.ownerId, mapAsset(asset));
          if (asset.exifInfo) {
            const exif = asset.exifInfo;
            this.websocketRepository.clientSend('AssetUploadReadyV2', asset.ownerId, {
              // TODO remove `on_upload_success` and then modify the query to select only the required fields)
              asset: {
                id: asset.id,
                ownerId: asset.ownerId,
                originalFileName: asset.originalFileName,
                thumbhash: asset.thumbhash ? hexOrBufferToBase64(asset.thumbhash) : null,
                checksum: hexOrBufferToBase64(asset.checksum),
                fileCreatedAt: asset.fileCreatedAt,
                fileModifiedAt: asset.fileModifiedAt,
                createdAt: asset.createdAt,
                localDateTime: asset.localDateTime,
                duration: asset.duration,
                type: asset.type,
                deletedAt: asset.deletedAt,
                isFavorite: asset.isFavorite,
                visibility: asset.visibility,
                livePhotoVideoId: asset.livePhotoVideoId,
                stackId: asset.stackId,
                libraryId: asset.libraryId,
                width: asset.width,
                height: asset.height,
                isEdited: asset.isEdited,
              },
              exif: {
                assetId: exif.assetId,
                description: exif.description,
                exifImageWidth: exif.exifImageWidth,
                exifImageHeight: exif.exifImageHeight,
                fileSizeInByte: exif.fileSizeInByte,
                orientation: exif.orientation,
                dateTimeOriginal: exif.dateTimeOriginal ? new Date(exif.dateTimeOriginal) : null,
                modifyDate: exif.modifyDate ? new Date(exif.modifyDate) : null,
                timeZone: exif.timeZone,
                latitude: exif.latitude,
                longitude: exif.longitude,
                projectionType: exif.projectionType,
                city: exif.city,
                state: exif.state,
                country: exif.country,
                make: exif.make,
                model: exif.model,
                lensModel: exif.lensModel,
                fNumber: exif.fNumber,
                focalLength: exif.focalLength,
                iso: exif.iso,
                exposureTime: exif.exposureTime,
                profileDescription: exif.profileDescription,
                rating: exif.rating,
                fps: exif.fps,
              },
            });
          }
        }

        break;
      }

      case JobName.SmartSearch: {
        if (item.data.source === 'upload') {
          await this.jobRepository.queue({ name: JobName.AssetDetectDuplicates, data: item.data });
        }
        break;
      }

      // no default
    }
  }
}
