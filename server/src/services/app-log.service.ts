import { BadRequestException, Injectable } from '@nestjs/common';
import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { AppLogCreateDto, AppLogDto } from 'src/dtos/app-log.dto.js';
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
  async create(auth: AuthDto, { reason, device, appVersion, log }: AppLogCreateDto): Promise<void> {
    const now = new Date();
    const header = [
      `User: ${auth.user.name} <${auth.user.email}> (${auth.user.id})`,
      `Sent: ${now.toISOString()} (${reason})`,
      `Device: ${device ?? 'unknown'}`,
      `App: ${appVersion ?? 'unknown'}`,
      '',
      '',
    ].join('\n');
    const content = Buffer.from(header + log, 'utf8');
    const folder = join(getAppLogFolder(), auth.user.id);
    const path = join(folder, `${now.toISOString().replaceAll(':', '-')}-${reason}.log`);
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
