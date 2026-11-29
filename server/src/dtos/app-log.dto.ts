import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { ApiCustomExtension } from 'src/enum.js';

/** The log is sent compressed (gzip), and kept so: at most this many bytes, as sent (the app sends its newest part) */
export const APP_LOG_MAX_BYTES = 4 * 1024 * 1024;
/** and at most this many once decompressed (the app keeps its last 2,000 messages: a few MB) */
export const APP_LOG_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
/** The multipart field of the file */
export const APP_LOG_FIELD = 'log';

const AppLogCreateSchema = z
  .object({
    reason: z
      .enum(['manual', 'crash'])
      .describe('manual: the user sent it; crash: the app sent it by itself after it crashed')
      .meta({ id: 'AppLogReason' }),
    device: z.string().max(200).optional().describe('The model and system of the phone'),
    appVersion: z.string().max(50).optional(),
    /** For the API docs and the client SDKs: file parts never reach the request body (the controller checks the file) */
    [APP_LOG_FIELD]: z
      .any()
      .optional()
      .describe('The log as the app exports it, compressed with gzip')
      .meta({ type: 'string', format: 'binary', [ApiCustomExtension.Required]: true }),
  })
  .meta({ id: 'AppLogCreateDto' });

const AppLogSchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    reason: z.string(),
    device: z.string().nullable(),
    appVersion: z.string().nullable(),
    size: z.int().describe('Bytes of the file (compressed)'),
    path: z.string().describe("Where the file is on the server's disk"),
    userId: z.string(),
    userName: z.string(),
    userEmail: z.string(),
  })
  .meta({ id: 'AppLogDto' });

export class AppLogCreateDto extends createZodDto(AppLogCreateSchema) {}
export class AppLogDto extends createZodDto(AppLogSchema) {}
