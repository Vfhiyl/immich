import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import { AppLogCreateDto, AppLogDto } from 'src/dtos/app-log.dto.js';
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
  @Endpoint({
    summary: 'Send the log of the app',
    description: "The log of the mobile app, for the server's administrators: kept as a file on the server's disk.",
    history: new HistoryBuilder().added('v3.4.2').alpha('v3.4.2'),
  })
  createAppLog(@Auth() auth: AuthDto, @Body() dto: AppLogCreateDto): Promise<void> {
    return this.service.create(auth, dto);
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
