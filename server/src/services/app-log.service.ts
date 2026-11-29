import { BadRequestException, Injectable } from '@nestjs/common';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gzipSync } from 'node:zlib';
import { StorageCore } from 'src/cores/storage.core.js';
import { APP_LOG_MAX_DECOMPRESSED_BYTES, AppLogCreateDto, AppLogDto } from 'src/dtos/app-log.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { BaseService } from 'src/services/base.service.js';

/** What is kept of the logs: per user the newest, all of them up to a size, none older than some days */
export const APP_LOGS_KEPT = { perUser: 10, totalBytes: 1024 * 1024 * 1024, days: 90 };

const DAY = 24 * 60 * 60 * 1000;

/** Where the logs are: in the media location, never on a storage backend */
export const getAppLogFolder = () => join(StorageCore.getMediaLocation(), 'logs', 'app');

/**
The logs users send from the mobile app, for administrators: a file each on the server's disk, which the
administration lists (with where it is) and deletes; they are not shown in the web
*/
@Injectable()
export class AppLogService extends BaseService {
  /**
  Keeps the log as it was sent (gzip), after a header of its own: a file may be a series of gzip members (RFC 1952,
  2.2), which `zcat` reads as one text
  */
  async create(auth: AuthDto, { reason, device, appVersion }: AppLogCreateDto, log?: Buffer): Promise<void> {
    if (!log) {
      throw new BadRequestException('No log');
    }
    await this.checkLog(log);

    const now = new Date();
    const header = [
      `User: ${auth.user.name} <${auth.user.email}> (${auth.user.id})`,
      `Sent: ${now.toISOString()} (${reason})`,
      `Device: ${device ?? 'unknown'}`,
      `App: ${appVersion ?? 'unknown'}`,
      '',
      '',
    ].join('\n');
    const content = Buffer.concat([gzipSync(header), log]);
    const folder = join(getAppLogFolder(), auth.user.id);
    const path = join(folder, `${now.toISOString().replaceAll(':', '-')}-${reason}.log.gz`);
    this.storageRepository.mkdirSync(folder);
    await this.storageRepository.createFile(path, content);
    await this.appLogRepository.create({
      userId: auth.user.id,
      reason,
      device: device ?? null,
      appVersion: appVersion ?? null,
      size: content.length,
      path,
    });
    this.logger.log(`${auth.user.email} sent a log of the app (${reason}, ${content.length} bytes): ${path}`);
    await this.removeExpired(now);
  }

  /** That the log is gzip as a whole, and not more than APP_LOG_MAX_DECOMPRESSED_BYTES decompressed (read as a stream) */
  private async checkLog(log: Buffer) {
    let decompressed = 0;
    const count = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        decompressed += chunk.length;
        callback(decompressed > APP_LOG_MAX_DECOMPRESSED_BYTES ? new Error('too large') : null);
      },
    });
    try {
      await pipeline(Readable.from([log]), createGunzip(), count);
    } catch {
      throw new BadRequestException(
        decompressed > APP_LOG_MAX_DECOMPRESSED_BYTES ? 'The log is too large' : 'The log is not gzip',
      );
    }
  }

  async getAll(): Promise<AppLogDto[]> {
    const logs = await this.appLogRepository.getAll();
    return logs.map((log) => ({ ...log, createdAt: new Date(log.createdAt).toISOString(), size: Number(log.size) }));
  }

  async delete(id: string): Promise<void> {
    const log = await this.appLogRepository.get(id);
    if (!log) {
      throw new BadRequestException('No such log');
    }
    await this.remove([log]);
  }

  /** Removes the logs beyond what is kept (APP_LOGS_KEPT), as one more is sent */
  private async removeExpired(now: Date) {
    const { perUser, totalBytes, days } = APP_LOGS_KEPT;
    const expired = await this.appLogRepository.getExpired(new Date(now.getTime() - days * DAY), perUser, totalBytes);
    await this.remove(expired);
  }

  private async remove(logs: Array<{ id: string; path: string }>) {
    for (const { path } of logs) {
      // gone already (deleted by hand) is fine
      await this.storageRepository.unlink(path).catch(() => {});
    }
    await this.appLogRepository.delete(logs.map(({ id }) => id));
  }
}
