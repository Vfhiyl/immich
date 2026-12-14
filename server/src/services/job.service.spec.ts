import { AssetType, ImmichWorker, JobName, JobStatus, QueueName } from 'src/enum.js';
import { JobService } from 'src/services/job.service.js';
import type { JobItem } from 'src/types.js';
import {
  EnvironmentFailure,
  JobRetryLater,
  MachineLearningUnavailableError,
  withJobRetryData,
} from 'src/utils/job-retry.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(JobService.name, () => {
  let sut: JobService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(JobService));

    mocks.config.getWorker.mockReturnValue(ImmichWorker.Microservices);
  });

  it('should work', () => {
    expect(sut).toBeDefined();
  });

  describe('onJobRun', () => {
    it('should queue metadata extraction when sidecar discovery is skipped', async () => {
      const job: JobItem = { name: JobName.SidecarCheck, data: { id: 'asset-1', source: 'upload' } };
      mocks.job.run.mockResolvedValue(JobStatus.Skipped);

      await sut.onJobRun(QueueName.Sidecar, job);

      expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
        name: JobName.AssetExtractMetadata,
        data: job.data,
      });
    });

    it('should process a successful job', async () => {
      mocks.job.run.mockResolvedValue(JobStatus.Success);

      const job: JobItem = { name: JobName.FileDelete, data: { files: ['path/to/file'] } };
      await sut.onJobRun(QueueName.BackgroundTask, job);

      expect(mocks.event.emit).toHaveBeenCalledWith('JobStart', QueueName.BackgroundTask, job);
      expect(mocks.event.emit).toHaveBeenCalledWith('JobSuccess', { job, response: JobStatus.Success });
      expect(mocks.event.emit).toHaveBeenCalledWith('JobComplete', QueueName.BackgroundTask, job);
      expect(mocks.logger.error).not.toHaveBeenCalled();
    });

    it('should fail in its queue when a job throws', async () => {
      const error = new Error('cannot decode');
      mocks.job.run.mockRejectedValue(error);

      const job: JobItem = { name: JobName.FileDelete, data: { files: ['path/to/file'] } };
      await expect(sut.onJobRun(QueueName.BackgroundTask, job)).rejects.toBe(error);

      expect(mocks.event.emit).toHaveBeenCalledWith('JobError', { job, error });
      expect(mocks.event.emit).toHaveBeenCalledWith('JobComplete', QueueName.BackgroundTask, job);
      expect(mocks.jobFailure.start).not.toHaveBeenCalled();
    });

    it('should track a job for a file from before it starts until it finishes', async () => {
      mocks.job.run.mockResolvedValue(JobStatus.Success);
      const job: JobItem = { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } };

      await sut.onJobRun(QueueName.ThumbnailGeneration, job);

      expect(mocks.jobFailure.start).toHaveBeenCalledWith(
        JobName.AssetGenerateThumbnails,
        'asset-1',
        expect.any(String),
      );
      expect(mocks.jobFailure.finish).toHaveBeenCalledWith(JobName.AssetGenerateThumbnails, 'asset-1');
      expect(mocks.jobFailure.fail).not.toHaveBeenCalled();
      expect(mocks.jobFailure.start.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.job.run.mock.invocationCallOrder[0],
      );
    });

    it('should record why a job for a file failed', async () => {
      mocks.job.run.mockRejectedValue(new Error('cannot decode'));
      const job: JobItem = { name: JobName.AssetEncodeVideo, data: { id: 'asset-1' } };

      await expect(sut.onJobRun(QueueName.VideoConversion, job)).rejects.toThrow('cannot decode');

      expect(mocks.jobFailure.fail).toHaveBeenCalledWith(JobName.AssetEncodeVideo, 'asset-1', 'cannot decode');
      expect(mocks.jobFailure.finish).not.toHaveBeenCalled();
    });

    it('should record a job for a file that returned failed', async () => {
      mocks.job.run.mockResolvedValue(JobStatus.Failed);
      const job: JobItem = { name: JobName.SmartSearch, data: { id: 'asset-1' } };

      await expect(sut.onJobRun(QueueName.SmartSearch, job)).rejects.toThrow();

      expect(mocks.jobFailure.fail).toHaveBeenCalledWith(JobName.SmartSearch, 'asset-1', expect.any(String));
      expect(mocks.event.emit).not.toHaveBeenCalledWith('JobError', expect.anything());
    });

    it('should put a job back for later without counting it as an attempt on its file', async () => {
      const retry = new JobRetryLater('Waiting for memory', 60_000, { admissionWaitingSince: 1 });
      mocks.job.run.mockRejectedValue(retry);
      const job: JobItem = { name: JobName.AssetEncodeVideo, data: { id: 'asset-1' } };

      await expect(sut.onJobRun(QueueName.VideoConversion, job)).rejects.toBe(retry);

      expect(mocks.jobFailure.withdraw).toHaveBeenCalledWith(JobName.AssetEncodeVideo, 'asset-1');
      expect(mocks.jobFailure.fail).not.toHaveBeenCalled();
      expect(mocks.event.emit).not.toHaveBeenCalledWith('JobError', expect.anything());
    });

    it('should put a job that failed because of the environment back for later, and hold its queue', async () => {
      mocks.job.run.mockRejectedValue(new MachineLearningUnavailableError('failed for all URLs'));
      const job: JobItem = { name: JobName.SmartSearch, data: { id: 'asset-1' } };

      const error = await sut.onJobRun(QueueName.SmartSearch, job).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(JobRetryLater);
      expect(error).toMatchObject({ delayMs: 60_000, data: { environmentRetries: 1 } });
      expect(mocks.job.holdWorker).toHaveBeenCalledWith(QueueName.SmartSearch, 60_000);
      expect(mocks.jobFailure.withdraw).toHaveBeenCalledWith(JobName.SmartSearch, 'asset-1');
      expect(mocks.jobFailure.fail).not.toHaveBeenCalled();
    });

    it('should wait longer each time the environment fails in a row, then fail, not on the file', async () => {
      const job: JobItem = { name: JobName.SmartSearch, data: { id: 'asset-1' } };
      const run = (environmentRetries: number) => {
        mocks.job.run.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        return withJobRetryData({ environmentRetries }, () => sut.onJobRun(QueueName.SmartSearch, job)).catch(
          (error: unknown) => error,
        );
      };

      await expect(run(3)).resolves.toMatchObject({ delayMs: 8 * 60_000, data: { environmentRetries: 4 } });
      await expect(run(6)).resolves.toMatchObject({ delayMs: 30 * 60_000 });
      const last = await run(8);
      expect(last).toBeInstanceOf(EnvironmentFailure);
      expect(mocks.jobFailure.fail).not.toHaveBeenCalled();
    });

    it('should put a job back that filled the disk, alone: the next jobs of its queue may fit', async () => {
      mocks.job.run.mockRejectedValue(
        Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }),
      );
      mocks.systemMetadata.get.mockResolvedValue(null);
      const job: JobItem = { name: JobName.AssetEncodeVideo, data: { id: 'asset-1' } };

      const error = await sut.onJobRun(QueueName.VideoConversion, job).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(JobRetryLater);
      expect(error).toMatchObject({ delayMs: 10 * 60_000, data: { diskWaitingSince: expect.any(Number) } });
      expect(mocks.job.holdWorker).not.toHaveBeenCalled();
      expect(mocks.jobFailure.fail).not.toHaveBeenCalled();
    });

    it('should tell the admin, once a day, that jobs wait for disk space', async () => {
      const admin = UserFactory.create({ isAdmin: true });
      mocks.user.getAdmin.mockResolvedValue(admin);
      mocks.notification.create.mockResolvedValue({ id: 'n', createdAt: new Date() } as never);
      mocks.systemMetadata.get.mockResolvedValue(null);
      const retry = new JobRetryLater('Waiting for disk space: needs 2 GiB, 1 GiB can be used', 600_000, {
        diskWaitingSince: 1,
        diskNeeded: 2,
      });
      mocks.job.run.mockRejectedValue(retry);
      const job: JobItem = { name: JobName.AssetEncodeVideo, data: { id: 'asset-1' } };

      await expect(sut.onJobRun(QueueName.VideoConversion, job)).rejects.toBe(retry);

      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: admin.id,
          title: 'Jobs are waiting for disk space',
          description: expect.stringContaining('needs 2 GiB, 1 GiB can be used'),
        }),
      );
      const [[, alerted]] = mocks.systemMetadata.set.mock.calls;
      mocks.notification.create.mockClear();
      mocks.systemMetadata.get.mockResolvedValue(alerted);

      await expect(sut.onJobRun(QueueName.VideoConversion, job)).rejects.toBe(retry);
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });

    it('should count how jobs end for the history of jobs, not those put back to wait for memory', async () => {
      const job: JobItem = {
        name: JobName.AssetGenerateThumbnails,
        data: { id: '0d3c5e8e-1f2a-4b3c-9d4e-5f6a7b8c9d0e' },
      };
      mocks.job.run.mockResolvedValueOnce(JobStatus.Success);
      await sut.onJobRun(QueueName.ThumbnailGeneration, job);
      mocks.job.run.mockRejectedValueOnce(new Error('immich-thumbnail exited with SIGKILL: '));
      await sut.onJobRun(QueueName.ThumbnailGeneration, job).catch(() => {});
      mocks.job.run.mockRejectedValueOnce(
        new JobRetryLater('Waiting for memory', 60_000, { admissionWaitingSince: 1 }),
      );
      await sut.onJobRun(QueueName.ThumbnailGeneration, job).catch(() => {});
      mocks.job.run.mockRejectedValueOnce(new MachineLearningUnavailableError('failed for all URLs'));
      await sut.onJobRun(QueueName.ThumbnailGeneration, job).catch(() => {});

      expect(mocks.jobHistory.record.mock.calls).toEqual([
        [QueueName.ThumbnailGeneration, JobName.AssetGenerateThumbnails, 'succeeded'],
        [
          QueueName.ThumbnailGeneration,
          JobName.AssetGenerateThumbnails,
          'failed',
          { error: expect.any(Error), category: 'out_of_memory', assetId: '0d3c5e8e-1f2a-4b3c-9d4e-5f6a7b8c9d0e' },
        ],
        [QueueName.ThumbnailGeneration, JobName.AssetGenerateThumbnails, 'retried'],
      ]);
    });

    it('should store a new database backup on the storage backend for backups', async () => {
      mocks.job.run.mockResolvedValue(JobStatus.Success);

      await sut.onJobRun(QueueName.BackupDatabase, { name: JobName.DatabaseBackup });

      expect(mocks.job.queue).toHaveBeenCalledWith({ name: JobName.DatabaseBackupStore });
    });

    it.each([JobStatus.Success, JobStatus.Skipped])(
      'should queue metadata extraction after a %s sidecar check and preserve its source',
      async (status) => {
        mocks.job.run.mockResolvedValue(status);
        const job: JobItem = { name: JobName.SidecarCheck, data: { id: 'asset-1', source: 'upload' } };

        await sut.onJobRun(QueueName.Sidecar, job);

        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
          name: JobName.AssetExtractMetadata,
          data: { id: 'asset-1', source: 'upload' },
        });
        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      },
    );

    it('should not queue metadata extraction after a failed sidecar check', async () => {
      mocks.job.run.mockResolvedValue(JobStatus.Failed);

      // (a job that failed fails in its queue, see 'should record a job for a file that returned failed')
      await expect(
        sut.onJobRun(QueueName.Sidecar, { name: JobName.SidecarCheck, data: { id: 'asset-1', source: 'upload' } }),
      ).rejects.toThrow();

      expect(mocks.job.queue).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    const tests: Array<{ item: JobItem; jobs: JobName[]; stub?: any }> = [
      {
        item: { name: JobName.StorageTemplateMigrationSingle, data: { id: 'asset-1', source: 'upload' } },
        jobs: [JobName.AssetGenerateThumbnails],
      },
      {
        item: { name: JobName.StorageTemplateMigrationSingle, data: { id: 'asset-1' } },
        jobs: [],
      },
      {
        item: { name: JobName.PersonGenerateThumbnail, data: { ownerId: 'owner-1', personGroupId: 'person-group-1' } },
        jobs: [],
      },
      {
        item: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } },
        jobs: [],
        stub: [AssetFactory.create({ id: 'asset-1' })],
      },
      {
        item: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1' } },
        jobs: [],
        stub: [AssetFactory.create({ id: 'asset-1', type: AssetType.Video })],
      },
      {
        item: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1', source: 'upload' } },
        jobs: [JobName.SmartSearch, JobName.AssetDetectFaces, JobName.Ocr],
        stub: [AssetFactory.create({ id: 'asset-1', livePhotoVideoId: newUuid() })],
      },
      {
        item: { name: JobName.AssetGenerateThumbnails, data: { id: 'asset-1', source: 'upload' } },
        jobs: [JobName.SmartSearch, JobName.AssetDetectFaces, JobName.Ocr, JobName.AssetEncodeVideo],
        stub: [AssetFactory.create({ id: 'asset-1', type: AssetType.Video })],
      },
      {
        item: { name: JobName.SmartSearch, data: { id: 'asset-1' } },
        jobs: [],
      },
      {
        item: { name: JobName.AssetDetectFaces, data: { id: 'asset-1' } },
        jobs: [],
      },
      {
        item: { name: JobName.FacialRecognition, data: { id: 'asset-1' } },
        jobs: [],
      },
    ];

    for (const { item, jobs, stub } of tests) {
      it(`should queue ${jobs.length} jobs when a ${item.name} job finishes successfully`, async () => {
        if (stub) {
          mocks.asset.getById.mockResolvedValue(stub[0]);
          mocks.asset.getByIdsWithAllRelationsButStacks.mockResolvedValue(stub);
        }

        mocks.job.run.mockResolvedValue(JobStatus.Success);

        await sut.onJobRun(QueueName.BackgroundTask, item);

        if (jobs.length > 1) {
          expect(mocks.job.queueAll).toHaveBeenCalledWith(
            jobs.map((jobName) => ({ name: jobName, data: expect.anything() })),
          );
        } else {
          expect(mocks.job.queue).toHaveBeenCalledTimes(jobs.length);
          for (const jobName of jobs) {
            expect(mocks.job.queue).toHaveBeenCalledWith({ name: jobName, data: expect.anything() });
          }
        }
      });

      it(`should not queue any jobs when ${item.name} fails`, async () => {
        mocks.job.run.mockResolvedValue(JobStatus.Failed);

        await expect(sut.onJobRun(QueueName.BackgroundTask, item)).rejects.toThrow(`${item.name} failed`);

        expect(mocks.job.queueAll).not.toHaveBeenCalled();
      });
    }
  });
});
