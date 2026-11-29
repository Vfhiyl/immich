import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { APP_LOG_FIELD, APP_LOG_MAX_BYTES, AppLogCreateDto, AppLogDto } from 'src/dtos/app-log.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { ApiTag } from 'src/enum.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { AppLogService } from 'src/services/app-log.service.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Server)
@Controller()
export class AppLogController {
  constructor(private service: AppLogService) {}

  @Post('app-logs')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ description: 'The log and where it comes from', type: AppLogCreateDto })
  @Endpoint({
    summary: 'Send the log of the app',
    description:
      "The log of the mobile app, compressed with gzip, for the server's administrators: kept as a file on the server's disk, as it was sent.",
    history: new HistoryBuilder().added('v3.4.2').alpha('v3.4.2'),
  })
  // held in memory (at most APP_LOG_MAX_BYTES): a larger one ends the request with 413
  @UseInterceptors(
    FileInterceptor(APP_LOG_FIELD, { limits: { fileSize: APP_LOG_MAX_BYTES, files: 1, fields: 10, fieldSize: 1024 } }),
  )
  createAppLog(
    @Auth() auth: AuthDto,
    @Body() dto: AppLogCreateDto,
    @UploadedFile() file: Express.Multer.File | undefined,
  ): Promise<void> {
    return this.service.create(auth, dto, file?.buffer);
  }

  @Get('admin/app-logs')
  @Authenticated({ admin: true })
  @Endpoint({
    summary: 'Get the logs users sent from the app',
    description: 'The logs users sent from the mobile app, the newest first, with where each is on the disk.',
    history: new HistoryBuilder().added('v3.4.2').alpha('v3.4.2'),
  })
  getAppLogs(): Promise<AppLogDto[]> {
    return this.service.getAll();
  }

  @Delete('admin/app-logs/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Authenticated({ admin: true })
  @Endpoint({
    summary: 'Delete a log sent from the app',
    description: 'Deletes the file of a log users sent from the mobile app.',
    history: new HistoryBuilder().added('v3.4.2').alpha('v3.4.2'),
  })
  deleteAppLog(@Param() { id }: UUIDParamDto): Promise<void> {
    return this.service.delete(id);
  }
}
