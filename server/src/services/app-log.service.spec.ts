import { BadRequestException } from '@nestjs/common';
import { gunzipSync, gzipSync } from 'node:zlib';
import { StorageCore } from 'src/cores/storage.core.js';
import { APP_LOG_MAX_DECOMPRESSED_BYTES } from 'src/dtos/app-log.dto.js';
import { APP_LOGS_KEPT, AppLogService } from 'src/services/app-log.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

describe(AppLogService.name, () => {
  let sut: AppLogService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AppLogService));
    StorageCore.setMediaLocation('/data');
    mocks.storage.createFile.mockResolvedValue();
    mocks.storage.unlink.mockResolvedValue();
    mocks.appLog.create.mockResolvedValue({} as never);
    mocks.appLog.getExpired.mockResolvedValue([]);
    mocks.appLog.delete.mockResolvedValue();
  });

  describe('create', () => {
    it("should keep the log as it was sent (gzip) on the server's disk, after whose it is", async () => {
      const log = gzipSync('the log');
      await sut.create(authStub.user1, { reason: 'crash', device: 'Pixel 8 (Android 15)', appVersion: '3.4.2-1' }, log);

      const [path, content] = mocks.storage.createFile.mock.calls[0];
      expect(path).toMatch(new RegExp(String.raw`^/data/logs/app/${authStub.user1.user.id}/.+-crash\.log\.gz$`));
      // the log itself, byte for byte, after a gzip member of its own
      expect(content.subarray(content.length - log.length).equals(log)).toBe(true);
      // read as one text (the members in a row), as zcat does
      const text = gunzipSync(content).toString('utf8');
      expect(text).toContain(`User: ${authStub.user1.user.name} <${authStub.user1.user.email}>`);
      expect(text).toContain('Device: Pixel 8 (Android 15)');
      expect(text).toContain('App: 3.4.2-1');
      expect(text.endsWith('\n\nthe log')).toBe(true);
      expect(mocks.appLog.create).toHaveBeenCalledWith({
        userId: authStub.user1.user.id,
        reason: 'crash',
        device: 'Pixel 8 (Android 15)',
        appVersion: '3.4.2-1',
        size: content.length,
        path,
      });
    });

    it('should remove what is no longer kept', async () => {
      mocks.appLog.getExpired.mockResolvedValue([{ id: 'old', path: '/data/logs/app/u/old.log' }] as never);

      await sut.create(authStub.user1, { reason: 'manual' }, gzipSync('the log'));

      const [before, perUser, totalBytes] = mocks.appLog.getExpired.mock.calls[0];
      expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(APP_LOGS_KEPT.days * 24 * 60 * 60 * 1000 - 1000);
      expect([perUser, totalBytes]).toEqual([APP_LOGS_KEPT.perUser, APP_LOGS_KEPT.totalBytes]);
      expect(mocks.storage.unlink).toHaveBeenCalledWith('/data/logs/app/u/old.log');
      expect(mocks.appLog.delete).toHaveBeenCalledWith(['old']);
    });

    it('should refuse what is not gzip, or too large once decompressed, and keep nothing', async () => {
      await expect(sut.create(authStub.user1, { reason: 'manual' }, Buffer.from('the log'))).rejects.toThrow(
        'The log is not gzip',
      );
      await expect(
        sut.create(authStub.user1, { reason: 'manual' }, gzipSync('the log').subarray(0, 12)),
      ).rejects.toThrow('The log is not gzip');
      await expect(sut.create(authStub.user1, { reason: 'manual' })).rejects.toBeInstanceOf(BadRequestException);
      // zeros: a few kilobytes that decompress to more than is taken
      const bomb = gzipSync(Buffer.alloc(APP_LOG_MAX_DECOMPRESSED_BYTES + 1));
      expect(bomb.length).toBeLessThan(1024 * 1024);
      await expect(sut.create(authStub.user1, { reason: 'manual' }, bomb)).rejects.toThrow('The log is too large');
      expect(mocks.storage.createFile).not.toHaveBeenCalled();
      expect(mocks.appLog.create).not.toHaveBeenCalled();
    });
  });

  describe('delete', () => {
    it('should delete the file and its record', async () => {
      mocks.appLog.get.mockResolvedValue({ id: 'log-1', path: '/data/logs/app/u/a.log' } as never);
      // gone from the disk already
      mocks.storage.unlink.mockRejectedValue(new Error('ENOENT'));

      await sut.delete('log-1');

      expect(mocks.appLog.delete).toHaveBeenCalledWith(['log-1']);
    });

    it('should refuse a log that does not exist', async () => {
      mocks.appLog.get.mockResolvedValue(void 0);
      await expect(sut.delete('nope')).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
