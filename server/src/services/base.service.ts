import { BadRequestException, Injectable } from '@nestjs/common';
import { Insertable } from 'kysely';
import { DateTime } from 'luxon';
import { join } from 'node:path';
import sanitize from 'sanitize-filename';
import { SALT_ROUNDS } from 'src/constants.js';
import { StorageCore, StorageLocation } from 'src/cores/storage.core.js';
import { UserAdmin } from 'src/database.js';
import { mapLoginResponse } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { LoginCodeResponseDto } from 'src/dtos/login-code.dto.js';
import { JobName, StorageBackendRole } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ActivityRepository } from 'src/repositories/activity.repository.js';
import { AlbumUserRepository } from 'src/repositories/album-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { AppLogRepository } from 'src/repositories/app-log.repository.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { AssetEditRepository } from 'src/repositories/asset-edit.repository.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { AssetJobRepository } from 'src/repositories/asset-job.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { AuthChallengeRepository } from 'src/repositories/auth-challenge.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { DownloadRepository } from 'src/repositories/download.repository.js';
import { DuplicateRepository } from 'src/repositories/duplicate.repository.js';
import { EmailRepository } from 'src/repositories/email.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { FaceDecisionRepository } from 'src/repositories/face-decision.repository.js';
import { IntegrityRepository } from 'src/repositories/integrity.repository.js';
import { JobFailureRepository } from 'src/repositories/job-failure.repository.js';
import { JobHistoryRepository } from 'src/repositories/job-history.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { MemoryRepository } from 'src/repositories/memory.repository.js';
import { MetadataRepository } from 'src/repositories/metadata.repository.js';
import { MachineLearningModelRepository } from 'src/repositories/ml-model.repository.js';
import { MoveRepository } from 'src/repositories/move.repository.js';
import { NotificationRepository } from 'src/repositories/notification.repository.js';
import { OAuthRepository } from 'src/repositories/oauth.repository.js';
import { OcrRepository } from 'src/repositories/ocr.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PasskeyRepository } from 'src/repositories/passkey.repository.js';
import { PersonUserRepository } from 'src/repositories/person-user.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { PluginRepository } from 'src/repositories/plugin.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { ServerInfoRepository } from 'src/repositories/server-info.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkAssetRepository } from 'src/repositories/shared-link-asset.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { StackRepository } from 'src/repositories/stack.repository.js';
import {
  LocalDerivedFile,
  StorageBackendRepository,
  StoredFile,
  isBuiltinStorageBackend,
} from 'src/repositories/storage-backend.repository.js';
import { StorageCheckRepository } from 'src/repositories/storage-check.repository.js';
import { OriginalRecovery, StorageDeletionRepository } from 'src/repositories/storage-deletion.repository.js';
import { StorageReplicaRepository } from 'src/repositories/storage-replica.repository.js';
import { StorageUsageRepository } from 'src/repositories/storage-usage.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TagRepository } from 'src/repositories/tag.repository.js';
import { TelemetryRepository } from 'src/repositories/telemetry.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { UploadSessionRepository } from 'src/repositories/upload-session.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { VersionHistoryRepository } from 'src/repositories/version-history.repository.js';
import { VideoStreamRepository } from 'src/repositories/video-stream.repository.js';
import { ViewRepository } from 'src/repositories/view-repository.js';
import { WebAuthnRepository } from 'src/repositories/webauthn.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { WorkflowRepository } from 'src/repositories/workflow.repository.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import type { LoginDetails } from 'src/services/auth.service.js';
import type { ClassConstructor } from 'src/types.js';
import {
  AccessPersonRequest,
  AccessRequest,
  checkAccess,
  checkPersonAccess,
  requireAccess,
  requirePersonAccess,
} from 'src/utils/access.js';
import { getConfig, updateConfig } from 'src/utils/config.js';
import { MachineLearningModels } from 'src/utils/ml-models.js';
import { detectMediaLocation } from 'src/utils/storage.js';
import { getPin, getTlsLocation } from 'src/utils/tls.js';

/** How long a code to sign a phone in is valid */
const LOGIN_CODE_LIFETIME_MS = 10 * 60 * 1000;

export const BASE_SERVICE_DEPENDENCIES = [
  LoggingRepository,
  AccessRepository,
  ActivityRepository,
  AlbumRepository,
  AlbumUserRepository,
  ApiKeyRepository,
  AppRepository,
  AssetRepository,
  AssetEditRepository,
  AssetFileRepository,
  AssetJobRepository,
  AuthChallengeRepository,
  ClusterGroupRepository,
  ConfigRepository,
  CronRepository,
  CryptoRepository,
  DatabaseRepository,
  DownloadRepository,
  DuplicateRepository,
  EmailRepository,
  EventRepository,
  IntegrityRepository,
  JobRepository,
  LibraryRepository,
  MachineLearningRepository,
  MapRepository,
  MediaRepository,
  MemoryRepository,
  MetadataRepository,
  MoveRepository,
  NotificationRepository,
  OAuthRepository,
  OcrRepository,
  PartnerRepository,
  PasskeyRepository,
  PersonRepository,
  PersonUserRepository,
  PluginRepository,
  ProcessRepository,
  SearchRepository,
  ServerInfoRepository,
  SessionRepository,
  SharedLinkRepository,
  SharedLinkAssetRepository,
  StackRepository,
  StorageBackendRepository,
  StorageCheckRepository,
  StorageDeletionRepository,
  StorageReplicaRepository,
  StorageUsageRepository,
  MachineLearningModelRepository,
  FaceDecisionRepository,
  JobFailureRepository,
  JobHistoryRepository,
  AppLogRepository,
  StorageRepository,
  SyncRepository,
  SyncCheckpointRepository,
  SystemMetadataRepository,
  TagRepository,
  TelemetryRepository,
  TrashRepository,
  UploadSessionRepository,
  UserRepository,
  VersionHistoryRepository,
  VideoStreamRepository,
  ViewRepository,
  WebAuthnRepository,
  WebsocketRepository,
  WorkflowRepository,
] as const;

@Injectable()
export class BaseService {
  protected storageCore: StorageCore;

  constructor(
    protected logger: LoggingRepository,
    protected accessRepository: AccessRepository,
    protected activityRepository: ActivityRepository,
    protected albumRepository: AlbumRepository,
    protected albumUserRepository: AlbumUserRepository,
    protected apiKeyRepository: ApiKeyRepository,
    protected appRepository: AppRepository,
    protected assetRepository: AssetRepository,
    protected assetEditRepository: AssetEditRepository,
    protected assetFileRepository: AssetFileRepository,
    protected assetJobRepository: AssetJobRepository,
    protected authChallengeRepository: AuthChallengeRepository,
    protected clusterGroupRepository: ClusterGroupRepository,
    protected configRepository: ConfigRepository,
    protected cronRepository: CronRepository,
    protected cryptoRepository: CryptoRepository,
    protected databaseRepository: DatabaseRepository,
    protected downloadRepository: DownloadRepository,
    protected duplicateRepository: DuplicateRepository,
    protected emailRepository: EmailRepository,
    protected eventRepository: EventRepository,
    protected integrityRepository: IntegrityRepository,
    protected jobRepository: JobRepository,
    protected libraryRepository: LibraryRepository,
    protected machineLearningRepository: MachineLearningRepository,
    protected mapRepository: MapRepository,
    protected mediaRepository: MediaRepository,
    protected memoryRepository: MemoryRepository,
    protected metadataRepository: MetadataRepository,
    protected moveRepository: MoveRepository,
    protected notificationRepository: NotificationRepository,
    protected oauthRepository: OAuthRepository,
    protected ocrRepository: OcrRepository,
    protected partnerRepository: PartnerRepository,
    protected passkeyRepository: PasskeyRepository,
    protected personRepository: PersonRepository,
    protected personUserRepository: PersonUserRepository,
    protected pluginRepository: PluginRepository,
    protected processRepository: ProcessRepository,
    protected searchRepository: SearchRepository,
    protected serverInfoRepository: ServerInfoRepository,
    protected sessionRepository: SessionRepository,
    protected sharedLinkRepository: SharedLinkRepository,
    protected sharedLinkAssetRepository: SharedLinkAssetRepository,
    protected stackRepository: StackRepository,
    protected storageBackendRepository: StorageBackendRepository,
    protected storageCheckRepository: StorageCheckRepository,
    protected storageDeletionRepository: StorageDeletionRepository,
    protected storageReplicaRepository: StorageReplicaRepository,
    protected storageUsageRepository: StorageUsageRepository,
    protected machineLearningModelRepository: MachineLearningModelRepository,
    protected faceDecisionRepository: FaceDecisionRepository,
    protected jobFailureRepository: JobFailureRepository,
    protected jobHistoryRepository: JobHistoryRepository,
    protected appLogRepository: AppLogRepository,
    protected storageRepository: StorageRepository,
    protected syncRepository: SyncRepository,
    protected syncCheckpointRepository: SyncCheckpointRepository,
    protected systemMetadataRepository: SystemMetadataRepository,
    protected tagRepository: TagRepository,
    protected telemetryRepository: TelemetryRepository,
    protected trashRepository: TrashRepository,
    protected uploadSessionRepository: UploadSessionRepository,
    protected userRepository: UserRepository,
    protected versionRepository: VersionHistoryRepository,
    protected videoStreamRepository: VideoStreamRepository,
    protected viewRepository: ViewRepository,
    protected webAuthnRepository: WebAuthnRepository,
    protected websocketRepository: WebsocketRepository,
    protected workflowRepository: WorkflowRepository,
  ) {
    this.logger.setContext(this.constructor.name);
    this.storageCore = StorageCore.create(
      assetRepository,
      configRepository,
      cryptoRepository,
      moveRepository,
      personRepository,
      storageRepository,
      systemMetadataRepository,
      this.logger,
    );
  }

  static create<T extends ClassConstructor<typeof BaseService>>(Service: T, ctx: BaseService) {
    const service = new Service(
      LoggingRepository.create(),
      ctx.accessRepository,
      ctx.activityRepository,
      ctx.albumRepository,
      ctx.albumUserRepository,
      ctx.apiKeyRepository,
      ctx.appRepository,
      ctx.assetRepository,
      ctx.assetEditRepository,
      ctx.assetFileRepository,
      ctx.assetJobRepository,
      ctx.authChallengeRepository,
      ctx.clusterGroupRepository,
      ctx.configRepository,
      ctx.cronRepository,
      ctx.cryptoRepository,
      ctx.databaseRepository,
      ctx.downloadRepository,
      ctx.duplicateRepository,
      ctx.emailRepository,
      ctx.eventRepository,
      ctx.integrityRepository,
      ctx.jobRepository,
      ctx.libraryRepository,
      ctx.machineLearningRepository,
      ctx.mapRepository,
      ctx.mediaRepository,
      ctx.memoryRepository,
      ctx.metadataRepository,
      ctx.moveRepository,
      ctx.notificationRepository,
      ctx.oauthRepository,
      ctx.ocrRepository,
      ctx.partnerRepository,
      ctx.passkeyRepository,
      ctx.personRepository,
      ctx.personUserRepository,
      ctx.pluginRepository,
      ctx.processRepository,
      ctx.searchRepository,
      ctx.serverInfoRepository,
      ctx.sessionRepository,
      ctx.sharedLinkRepository,
      ctx.sharedLinkAssetRepository,
      ctx.stackRepository,
      ctx.storageBackendRepository,
      ctx.storageCheckRepository,
      ctx.storageDeletionRepository,
      ctx.storageReplicaRepository,
      ctx.storageUsageRepository,
      ctx.machineLearningModelRepository,
      ctx.faceDecisionRepository,
      ctx.jobFailureRepository,
      ctx.jobHistoryRepository,
      ctx.appLogRepository,
      ctx.storageRepository,
      ctx.syncRepository,
      ctx.syncCheckpointRepository,
      ctx.systemMetadataRepository,
      ctx.tagRepository,
      ctx.telemetryRepository,
      ctx.trashRepository,
      ctx.uploadSessionRepository,
      ctx.userRepository,
      ctx.versionRepository,
      ctx.videoStreamRepository,
      ctx.viewRepository,
      ctx.webAuthnRepository,
      ctx.websocketRepository,
      ctx.workflowRepository,
    );

    service.logger.setContext(BaseService.name);

    return service as InstanceType<T>;
  }

  get worker() {
    return this.configRepository.getWorker();
  }

  /** Which models the tasks of machine learning make their results with, and the rebuilds when they change */
  protected get machineLearningModels() {
    return new MachineLearningModels({
      databaseRepository: this.databaseRepository,
      jobRepository: this.jobRepository,
      logger: this.logger,
      machineLearningModelRepository: this.machineLearningModelRepository,
      systemMetadataRepository: this.systemMetadataRepository,
    });
  }

  private get configRepos() {
    return {
      configRepo: this.configRepository,
      metadataRepo: this.systemMetadataRepository,
      logger: this.logger,
    };
  }

  getConfig(options: { withCache: boolean }) {
    return getConfig(this.configRepos, options);
  }

  updateConfig(newConfig: SystemConfig) {
    return updateConfig(this.configRepos, newConfig);
  }

  requireAccess(request: AccessRequest) {
    return requireAccess(this.accessRepository, request);
  }

  checkAccess(request: AccessRequest) {
    return checkAccess(this.accessRepository, request);
  }

  requirePersonAccess(request: AccessPersonRequest) {
    return requirePersonAccess(this.accessRepository, request);
  }

  checkPersonAccess(request: AccessPersonRequest) {
    return checkPersonAccess(this.accessRepository, request);
  }

  async isSetupAvailable(): Promise<boolean> {
    const { setup } = this.configRepository.getEnv();
    return setup.allow && !(await this.userRepository.hasAdmin());
  }

  async requireSetupAvailable(): Promise<void> {
    if (!(await this.isSetupAvailable())) {
      throw new BadRequestException('Admin setup is not available');
    }
  }

  async createUser(dto: Omit<Insertable<UserTable>, 'clusterGroupId'> & { email: string }): Promise<UserAdmin> {
    const exists = await this.userRepository.getByEmail(dto.email);
    if (exists) {
      this.logger.debug('User creation rejected: user already exists');
      throw new BadRequestException('Email is not available');
    }

    if (!dto.isAdmin) {
      const localAdmin = await this.userRepository.getAdmin();
      if (!localAdmin) {
        throw new BadRequestException('The first registered account must the administrator.');
      }
    }

    const payload: Omit<Insertable<UserTable>, 'clusterGroupId'> = { ...dto };
    if (payload.password) {
      payload.password = await this.cryptoRepository.hashBcrypt(payload.password, SALT_ROUNDS);
    }
    if (payload.storageLabel) {
      payload.storageLabel = sanitize(payload.storageLabel);
    }

    const clusterGroup = await this.clusterGroupRepository.create();
    const user = await this.userRepository.create({ ...payload, clusterGroupId: clusterGroup.id });

    await this.eventRepository.emit('UserCreate', user);

    return user;
  }

  /**
  Register files on configured backends to be deleted once their delay has passed, which is written with each one so
  that a shorter delay configured later does not delete it earlier. Originals can carry what recovering them needs.
  */
  protected async registerDeletions(files: Array<StorageLocation & OriginalRecovery>) {
    const now = DateTime.now();
    await this.storageDeletionRepository.register(
      files.map(({ backendId, key, ...recovery }) => {
        const { days, isOriginal } = this.storageBackendRepository.getDeletionDelay(backendId);
        return { backendId, key, isOriginal, notBefore: now.plus({ days }).toJSDate(), ...recovery };
      }),
    );
  }

  /**
  Record newly stored files in the database. If that fails, files stored on a backend under new keys would be lost,
  so they are deleted; files written to their path may be the ones already recorded there and are kept, as before.
  */
  protected async recordStoredFiles<T>(files: StorageLocation[], record: () => Promise<T>): Promise<T> {
    try {
      return await record();
    } catch (error) {
      const locations = files
        .filter(({ backendId }) => !isBuiltinStorageBackend(backendId))
        .map(({ backendId, key }) => ({ backendId, key }));
      if (locations.length > 0) {
        // never recorded, so nothing can need them
        await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: [], locations, immediate: true } });
      }
      throw error;
    }
  }

  /**
  Move a derived file from the local disk to the backend for derived files: stored there under a new key (checked by
  size and checksum, as every stored file), recorded there if it is still recorded on the local disk (it may have been
  made again meanwhile), and only then deleted from the local disk. Interrupted anywhere, what is recorded is complete;
  run again, it goes on with what is left. Returns whether it was moved
  */
  protected async moveToDerivedBackend(file: LocalDerivedFile): Promise<boolean> {
    const path = this.storageBackendRepository.getLocalPath({
      path: file.path,
      backendId: file.backendId,
      key: file.key,
    });
    let stored: StoredFile;
    try {
      stored = await this.storageBackendRepository.storeFile(StorageBackendRole.Derived, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.warn(`Derived file ${path} is not on the local disk, not moved to the storage backend`);
        return false;
      }
      throw error;
    }

    const moved = await this.recordStoredFiles([stored], () =>
      this.storageBackendRepository.relocateDerivedFile(file, stored),
    );
    // the local file once moved; else the copy, which nothing records
    const unused = moved
      ? { backendId: file.backendId, key: file.key }
      : { backendId: stored.backendId, key: stored.key };
    await this.jobRepository.queue({
      name: JobName.FileDelete,
      data: { files: [], locations: [unused], immediate: true },
    });
    return moved;
  }

  protected async createLoginResponse(
    user: UserAdmin,
    loginDetails: LoginDetails,
    oauthSid?: string,
    oauthBearerToken?: string,
  ) {
    const token = this.cryptoRepository.randomBytesAsText(32);
    const hashed = this.cryptoRepository.hashSha256(token);

    await this.sessionRepository.create({
      token: hashed,
      deviceOS: loginDetails.deviceOS,
      deviceType: loginDetails.deviceType,
      appVersion: loginDetails.appVersion,
      userId: user.id,
      oauthSid: oauthSid ?? null,
      oauthBearerToken: oauthBearerToken ?? null,
    });

    return mapLoginResponse(user, token);
  }

  /**
  A one-time code to sign a user's phone in, shown as a QR code that the mobile app scans: it holds the server (the
  external domain of the settings), a code that is valid for a few minutes, once, and in self-signed mode the pin of
  the key of the HTTPS port, which the app trusts from then on. The phone gets a session of its own; the user's
  password is not in it. `createdBy`: the administrator, none on the command line.
  */
  protected async issueLoginCode(
    user: { id: string; email: string },
    createdBy?: { id: string; email: string },
  ): Promise<LoginCodeResponseDto> {
    const { server } = await this.getConfig({ withCache: false });
    if (!server.externalDomain) {
      throw new BadRequestException(
        'Set the external domain in the server settings first: it is the address the mobile app signs in to',
      );
    }

    const code = this.cryptoRepository.randomBytesAsText(32);
    const expiresAt = new Date(Date.now() + LOGIN_CODE_LIFETIME_MS);
    await this.sessionRepository.createLoginCode({
      code: this.cryptoRepository.hashSha256(code),
      userId: user.id,
      createdById: createdBy?.id ?? null,
      expiresAt,
    });
    this.logger.log(`${createdBy?.email ?? 'The command line'} showed a code to sign in ${user.email}`);

    const pin = await this.getTlsPin();
    const url = new URL('immich://login');
    url.searchParams.set('server', server.externalDomain);
    url.searchParams.set('code', code);
    if (pin) {
      // base64url: no `+`, which some scanners and apps turn into a space
      url.searchParams.set('pin', Buffer.from(pin, 'base64').toString('base64url'));
    }
    return { url: url.href, server: server.externalDomain, pin, expiresAt: expiresAt.toISOString() };
  }

  /** In self-signed mode, the pin of the key of the HTTPS port (made when the server started) */
  protected async getTlsPin(): Promise<string | undefined> {
    const { selfSignedTls, storage } = this.configRepository.getEnv();
    if (!selfSignedTls) {
      return;
    }
    const mediaLocation = detectMediaLocation(storage.mediaLocation, (path) => this.storageRepository.existsSync(path));
    const key = await this.storageRepository.readFile(join(getTlsLocation(selfSignedTls, mediaLocation), 'key.pem'));
    return getPin(key.toString('utf8'));
  }
}
