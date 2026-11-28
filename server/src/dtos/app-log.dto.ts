import { createZodDto } from 'nestjs-zod';
import z from 'zod';

/** The most a log may be: the app sends its most recent part */
export const APP_LOG_MAX_LENGTH = 8 * 1024 * 1024;

const AppLogCreateSchema = z
  .object({
    reason: z
      .enum(['manual', 'crash'])
      .describe('manual: the user sent it; crash: the app sent it by itself after it crashed')
      .meta({ id: 'AppLogReason' }),
    device: z.string().max(200).optional().describe('The model and system of the phone'),
    appVersion: z.string().max(50).optional(),
    log: z.string().max(APP_LOG_MAX_LENGTH).describe('The log, as the app exports it'),
  })
  .meta({ id: 'AppLogCreateDto' });

const AppLogSchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    reason: z.string(),
    device: z.string().nullable(),
    appVersion: z.string().nullable(),
    size: z.int().describe('Bytes of the file'),
    path: z.string().describe("Where the file is on the server's disk"),
    userId: z.string(),
    userName: z.string(),
    userEmail: z.string(),
  })
  .meta({ id: 'AppLogDto' });

export class AppLogCreateDto extends createZodDto(AppLogCreateSchema) {}
export class AppLogDto extends createZodDto(AppLogSchema) {}
