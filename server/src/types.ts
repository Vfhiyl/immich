import { WorkflowTrigger } from '@immich/plugin-sdk';
import { ShallowDehydrateObject } from 'kysely';
import { Mocked } from 'vitest';
import { VECTOR_EXTENSIONS } from 'src/constants.js';
import { AssetFile } from 'src/database.js';
import { UploadFieldName } from 'src/dtos/asset-media.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { AssetEditActionItem } from 'src/dtos/editing.dto.js';
import { SetMaintenanceModeDto } from 'src/dtos/maintenance.dto.js';
import {
  AacProfile,
  AssetOrder,
  AssetType,
  Av1Profile,
  ColorMatrix,
  ColorPrimaries,
  ColorTransfer,
  DvProfile,
  DvSignalCompatibility,
  ExifOrientation,
  H264Profile,
  HevcProfile,
  ImageFormat,
  IntegrityReport,
  JobName,
  MemoryType,
  PersonUpdateStrategy,
  QueueName,
  StorageFolder,
  SyncEntityType,
  SystemMetadataKey,
  TranscodeTarget,
  UserMetadataKey,
} from 'src/enum.js';
import type { MemoryKillState } from 'src/utils/memory-kills.js';
import type { BackoffLevel, ResourceSample } from 'src/utils/ml-backoff.js';
import type { MachineLearningModelsState } from 'src/utils/ml-models.js';
import type { SyncDeleteRetentionState } from 'src/utils/sync-retention.js';

export type DeepPartial<T> = T extends Date
  ? T
  : T extends Array<infer R>
    ? DeepPartial<R>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

export type RepositoryInterface<T extends object> = Pick<T, keyof T>;

export type ImageOptions = {
  format: ImageFormat;
  quality: number;
  progressive?: boolean;
  decodingTier: 0 | 1 | 2 | 3 | 4;
};

export type FullsizeImageOptions = ImageOptions & { enabled: boolean };

export type RawImageInfo = {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
};

export type Bitmap = {
  data: Buffer;
  info: RawImageInfo;
  /** The pixels are in this file (libvips' format, mapped into memory when read) rather than in `data`; it is removed
  by MediaRepository.releaseImage */
  file?: string;
};

type ImageColorOptions = {
  colorspace: string;
  processInvalidImages: boolean;
};

export interface DecodeToBufferOptions extends ImageColorOptions {
  size?: number;
  /** `size` is the shorter side of the result whatever its shape, not the size of a preview (getDerivedScale) */
  shortSide?: boolean;
  orientation?: ExifOrientation;
}

export type TransformOptions = {
  size?: number;
  /** derived: the size of a preview or thumbnail (getDerivedScale); outside: `size` is the shorter side */
  fit?: 'inside' | 'outside' | 'derived';
  edits?: AssetEditActionItem[];
};

export type ShrinkOptions = Pick<ImageColorOptions, 'colorspace'> & {
  size: number;
  edits?: AssetEditActionItem[];
};

export type GenerateThumbnailOptions = ImageOptions & ImageColorOptions & TransformOptions;
export type GenerateThumbhashOptions = ImageColorOptions & Pick<TransformOptions, 'edits'>;

export interface VideoStreamInfo {
  index: number;
  height: number;
  width: number;
  rotation: number;
  codecName: string | null;
  profile: H264Profile | HevcProfile | Av1Profile | null;
  level: number | null;
  frameCount: number;
  frameRate: number | null;
  timeBase: number | null;
  bitrate: number;
  pixelFormat: string;
  colorPrimaries: ColorPrimaries;
  colorMatrix: ColorMatrix;
  colorTransfer: ColorTransfer;
  dvProfile: DvProfile | null;
  dvLevel: number | null;
  dvBlSignalCompatibilityId: DvSignalCompatibility | null;
}

export interface AudioStreamInfo {
  index: number;
  codecName: string | null;
  profile: AacProfile | null;
  bitrate: number;
}

/** Packet-derived video data needed for accurate HLS playlists. */
export interface VideoPacketInfo {
  /** Sum of source packet duration across all packets (includes discard). */
  totalDuration: number;
  /** Post-discard packet count. */
  packetCount: number;
  /** Output CFR frame count at `packetCount / format.duration`. */
  outputFrames: number;
  /** All keyframe PTS in source ticks, including pre-roll discard keyframes. */
  keyframePts: number[];
  /** Cumulative packet duration through each keyframe, inclusive. */
  keyframeAccDuration: number[];
  /** Each keyframe's own packet duration (needed for VFR). */
  keyframeOwnDuration: number[];
}

export interface VideoFormat {
  formatName?: string;
  formatLongName?: string;
  duration: number;
  bitrate: number;
}

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface VideoInfo {
  format: VideoFormat;
  videoStreams: VideoStreamInfo[];
  audioStreams: AudioStreamInfo[];
}

export interface TranscodeCommand {
  inputOptions: string[];
  outputOptions: string[];
  twoPass: boolean;
  progress: {
    frameCount: number;
    percentInterval: number;
  };
}

export interface VideoTuning {
  strictGop: boolean;
  lowLatency: boolean;
}

export interface HlsCommandOptions {
  initFilename: string;
  inputPath: string;
  packetCount: number;
  playlistFilename: string;
  seekSeconds?: number;
  segmentDuration: number;
  segmentFilename: string;
  startSegment: number;
  target: TranscodeTarget;
  timeBase: number;
  totalDuration: number;
}

export interface BitrateDistribution {
  max: number;
  target: number;
  min: number;
  unit: string;
}

export interface VideoCodecSWConfig {
  getCommand(
    target: TranscodeTarget,
    video: VideoStreamInfo,
    audio?: AudioStreamInfo,
    format?: VideoFormat,
  ): TranscodeCommand;
  getHlsCommand(options: HlsCommandOptions, video: VideoStreamInfo, audio?: AudioStreamInfo): string[];
}

export interface ProbeOptions {
  countFrames: boolean;
}

export interface VideoInterfaces {
  dri: string[];
  mali: boolean;
}

export type ConcurrentQueueName = Exclude<
  QueueName,
  | QueueName.StorageTemplateMigration
  | QueueName.FacialRecognition
  | QueueName.DuplicateDetection
  | QueueName.BackupDatabase
>;

export type Jobs = { [K in JobItem['name']]: (JobItem & { name: K })['data'] };
export type JobOf<T extends JobName> = Jobs[T];

export interface IBaseJob {
  force?: boolean;
}

export interface IDelayedJob extends IBaseJob {
  /** The minimum time to wait to execute this job, in milliseconds. */
  delay?: number;
}

export type JobSource = 'upload' | 'sidecar-write' | 'copy' | 'edit';
export interface IPersonJob {
  ownerId: string;
  personGroupId: string;
}

export interface IEntityJob extends IBaseJob {
  id: string;
  source?: JobSource;
  notify?: boolean;
}

/** A job of a model for a photo; a rebuild queues it with a priority, behind the photos that were just uploaded */
export interface IMachineLearningJob extends IEntityJob {
  priority?: number;
}

/** A step of a rebuild: the generation it was queued for, which a later change of the model makes stale */
export interface IModelRebuildJob extends IBaseJob {
  generation: number;
  /** Whether this is the last step, which runs after the jobs it queued */
  finish?: boolean;
  priority?: number;
  /** The minimum time to wait to execute this job, in milliseconds */
  delay?: number;
}

export interface IAssetDeleteJob extends IEntityJob {
  deleteOnDisk: boolean;
}

export interface ILibraryFileJob {
  libraryId: string;
  paths: string[];
  progressCounter?: number;
  totalAssets?: number;
}

export interface ILibraryBulkIdsJob {
  libraryId: string;
  importPaths: string[];
  exclusionPatterns: string[];
  assetIds: string[];
  progressCounter: number;
  totalAssets: number;
}

export interface IStorageCheckJob extends IBaseJob {
  /** Run although it is not due, e.g. when an administrator asks for it */
  force?: boolean;
}

export interface IDeleteFilesJob extends IBaseJob {
  /** Local paths, for temporary files and files recorded before storage backends existed */
  files: Array<string | null | undefined>;
  /**
  Files on a storage backend. Files of the built-in backends are deleted right away; files on configured backends are
  registered to be deleted once their delay has passed
  */
  locations?: Array<{ backendId: string; key: string }>;
  /** Delete files on configured backends right away, for files that were stored but never recorded */
  immediate?: boolean;
}

export interface IDeferrableJob extends IEntityJob {
  deferred?: boolean;
}

export interface INightlyJob extends IBaseJob {
  nightly?: boolean;
}

export type EmailImageAttachment = {
  filename: string;
  path: string;
  cid: string;
};

export interface IEmailJob {
  to: string;
  subject: string;
  html: string;
  text: string;
  imageAttachments?: EmailImageAttachment[];
}

export interface INotifySignupJob extends IEntityJob {
  password?: string;
}

export interface INotifyAlbumInviteJob extends IEntityJob {
  recipientId: string;
  senderName: string;
}

export interface INotifyAlbumUpdateJob extends IEntityJob, IDelayedJob {
  recipientId: string;
}

export interface IIntegrityJob {
  refreshOnly?: boolean;
}

export interface IIntegrityDeleteReportTypeJob {
  type?: IntegrityReport;
}

export interface IIntegrityDeleteReportsJob {
  reports: {
    id: string;
    assetId: string | null;
    fileAssetId: string | null;
    path: string;
  }[];
}

export interface IIntegrityUntrackedFilesJob {
  type: 'asset' | 'asset_file';
  paths: string[];
}

export interface IIntegrityMissingFilesJob {
  items: ({ path: string; reportId: string | null } & (
    { assetId: string; fileAssetId: null } | { assetId: null; fileAssetId: string }
  ))[];
}

export interface IIntegrityPathWithReportJob {
  items: { path: string; reportId: string | null }[];
}

export interface IIntegrityPathWithChecksumJob {
  items: { path: string; reportId: string | null; checksum?: string | null }[];
}

export interface IFacialRecognitionQueueAll extends INightlyJob {
  clusterGroupId?: string;
}

export interface JobCounts {
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  waiting: number;
}

export type JobItem =
  // Audit
  | { name: JobName.AuditTableCleanup; data?: IBaseJob }
  | { name: JobName.FileLocationBackfill; data?: IBaseJob }
  | { name: JobName.LocalCopyCleanup; data?: IBaseJob }
  | { name: JobName.StorageDeletionRun; data?: IBaseJob }
  | { name: JobName.UploadSessionCleanup; data?: IBaseJob }
  | { name: JobName.DatabaseBackupStore; data?: IBaseJob }
  | { name: JobName.StorageReconcile; data?: IStorageCheckJob }
  | { name: JobName.StorageVerify; data?: IStorageCheckJob }
  | { name: JobName.StorageReplicate; data?: IBaseJob }
  | { name: JobName.StorageReplicaReconcile; data?: IStorageCheckJob }
  | { name: JobName.StorageReplicaVerify; data?: IStorageCheckJob }
  | { name: JobName.StorageRestoreDrill; data?: IStorageCheckJob }
  | { name: JobName.StorageExport; data?: IBaseJob }
  | { name: JobName.StorageUsageSnapshot; data?: IBaseJob }

  // Backups
  | { name: JobName.DatabaseBackup; data?: IBaseJob }

  // Transcoding
  | { name: JobName.AssetEncodeVideoQueueAll; data: IBaseJob }
  | { name: JobName.AssetEncodeVideo; data: IEntityJob }

  // Thumbnails
  | { name: JobName.AssetGenerateThumbnailsQueueAll; data: IBaseJob }
  | { name: JobName.AssetGenerateThumbnails; data: IEntityJob }

  // User
  | { name: JobName.UserDeleteCheck; data?: IBaseJob }
  | { name: JobName.UserDelete; data: IEntityJob }
  | { name: JobName.UserSyncUsage; data?: IBaseJob }

  // Storage Template
  | { name: JobName.StorageTemplateMigration; data?: IBaseJob }
  | { name: JobName.StorageTemplateMigrationSingle; data: IEntityJob }

  // Migration
  | { name: JobName.FileMigrationQueueAll; data?: IBaseJob }
  | { name: JobName.AssetFileMigration; data: IEntityJob }
  | { name: JobName.PersonFileMigration; data: IPersonJob }

  // Metadata Extraction
  | { name: JobName.AssetExtractMetadataQueueAll; data: IBaseJob }
  | { name: JobName.AssetExtractMetadata; data: IEntityJob }

  // Notifications
  | { name: JobName.NotificationsCleanup; data?: IBaseJob }

  // Sidecar Scanning
  | { name: JobName.SidecarQueueAll; data: IBaseJob }
  | { name: JobName.SidecarCheck; data: IEntityJob }
  | { name: JobName.SidecarWrite; data: IEntityJob }

  // Facial Recognition
  | { name: JobName.AssetDetectFacesQueueAll; data: IBaseJob }
  | { name: JobName.AssetDetectFaces; data: IMachineLearningJob }
  | { name: JobName.FaceDetectionRebuild; data: IModelRebuildJob }
  | { name: JobName.FaceRegroup; data: IModelRebuildJob }
  | { name: JobName.FacialRecognitionQueueAll; data: IFacialRecognitionQueueAll }
  | { name: JobName.FacialRecognition; data: IDeferrableJob }
  | { name: JobName.PersonGenerateThumbnail; data: IPersonJob }

  // Smart Search
  | { name: JobName.SmartSearchQueueAll; data: IBaseJob }
  | { name: JobName.SmartSearch; data: IMachineLearningJob }
  | { name: JobName.SmartSearchRebuild; data: IModelRebuildJob }
  | { name: JobName.SmartSearchBias; data?: IBaseJob }
  | { name: JobName.AssetEmptyTrash; data?: IBaseJob }

  // Duplicate Detection
  | { name: JobName.AssetDetectDuplicatesQueueAll; data: IBaseJob }
  | { name: JobName.AssetDetectDuplicates; data: IEntityJob }

  // Memories
  | { name: JobName.MemoryCleanup; data?: IBaseJob }
  | { name: JobName.MemoryGenerate; data?: IBaseJob }

  // Filesystem
  | { name: JobName.FileDelete; data: IDeleteFilesJob }

  // Cleanup
  | { name: JobName.SessionCleanup; data?: IBaseJob }
  | { name: JobName.AuthChallengeCleanup; data?: IBaseJob }
  | { name: JobName.HlsSessionCleanup; data?: IBaseJob }

  // Tags
  | { name: JobName.TagCleanup; data?: IBaseJob }

  // Asset Deletion
  | { name: JobName.PersonCleanup; data?: IBaseJob }
  | { name: JobName.AssetDelete; data: IAssetDeleteJob }
  | { name: JobName.AssetDeleteCheck; data?: IBaseJob }

  // Library Management
  | { name: JobName.LibrarySyncFiles; data: ILibraryFileJob }
  | { name: JobName.LibrarySyncFilesQueueAll; data: IEntityJob }
  | { name: JobName.LibrarySyncAssetsQueueAll; data: IEntityJob }
  | { name: JobName.LibrarySyncAssets; data: ILibraryBulkIdsJob }
  | { name: JobName.LibraryRemoveAsset; data: ILibraryFileJob }
  | { name: JobName.LibraryDelete; data: IEntityJob }
  | { name: JobName.LibraryScanQueueAll; data?: IBaseJob }
  | { name: JobName.LibraryDeleteCheck; data: IBaseJob }

  // Notification
  | { name: JobName.SendMail; data: IEmailJob }
  | { name: JobName.NotifyAlbumInvite; data: INotifyAlbumInviteJob }
  | { name: JobName.NotifyAlbumUpdate; data: INotifyAlbumUpdateJob }
  | { name: JobName.NotifyUserSignup; data: INotifySignupJob }

  // Version check
  | { name: JobName.VersionCheck; data: IBaseJob }

  // OCR
  | { name: JobName.OcrQueueAll; data: IBaseJob }
  | { name: JobName.Ocr; data: IMachineLearningJob }
  | { name: JobName.OcrRebuild; data: IModelRebuildJob }

  // Workflow
  | { name: JobName.WorkflowAssetTrigger; data: { workflowId: string; assetId: string; trigger: WorkflowTrigger } }

  // Integrity
  | { name: JobName.IntegrityUntrackedFilesQueueAll; data?: IIntegrityJob }
  | { name: JobName.IntegrityUntrackedFiles; data: IIntegrityUntrackedFilesJob }
  | { name: JobName.IntegrityUntrackedFilesRefresh; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityMissingFilesQueueAll; data?: IIntegrityJob }
  | { name: JobName.IntegrityMissingFiles; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityMissingFilesRefresh; data: IIntegrityPathWithReportJob }
  | { name: JobName.IntegrityChecksumFiles; data?: IIntegrityJob }
  | { name: JobName.IntegrityChecksumFilesRefresh; data?: IIntegrityPathWithChecksumJob }
  | { name: JobName.IntegrityDeleteReportType; data: IIntegrityDeleteReportTypeJob }
  | { name: JobName.IntegrityDeleteReports; data: IIntegrityDeleteReportsJob }

  // Editor
  | { name: JobName.AssetEditThumbnailGeneration; data: IEntityJob };

export type VectorExtension = (typeof VECTOR_EXTENSIONS)[number];

export interface ExtensionVersion {
  name: VectorExtension;
  availableVersion: string | null;
  installedVersion: string | null;
}

export interface ImmichFile extends Express.Multer.File {
  uuid: string;
  /** sha1 hash of file */
  checksum: Buffer;
}

export interface UploadFile {
  uuid: string;
  checksum: Buffer;
  originalPath: string;
  originalName: string;
  size: number;
}

export interface UploadBody {
  filename?: string;
  [key: string]: unknown;
}

export type UploadRequest = {
  auth: AuthDto | null;
  fieldName: UploadFieldName;
  file: UploadFile;
  body: UploadBody;
};

export interface UploadFiles {
  assetData: ImmichFile[];
  sidecarData: ImmichFile[];
}

export interface IBulkAsset {
  getAssetIds: (id: string, assetIds: string[]) => Promise<Set<string>>;
  addAssetIds: (id: string, assetIds: string[]) => Promise<void>;
  removeAssetIds: (id: string, assetIds: string[]) => Promise<void>;
}

export type SyncAck = {
  type: SyncEntityType;
  updateId: string;
  extraId?: string;
};

export type StorageAsset = {
  id: string;
  ownerId: string;
  livePhotoVideoId: string | null;
  type: AssetType;
  isExternal: boolean;
  checksum: Buffer;
  timeZone: string | null;
  fileCreatedAt: Date;
  originalPath: string;
  originalFileName: string;
  fileSizeInByte: number | null;
  files: AssetFile[];
  make: string | null;
  model: string | null;
  lensModel: string | null;
};

export type OnThisDayData = { year: number };
export type BirthdayData = { personId: string; personName: string; year: number };

export interface MemoryData {
  [MemoryType.OnThisDay]: OnThisDayData;
  [MemoryType.Birthday]: BirthdayData;
}

export type VersionCheckMetadata = { checkedAt: string; releaseVersion: string };
export type SystemFlags = { mountChecks: Record<StorageFolder, boolean> };
export type MaintenanceModeState =
  { isMaintenanceMode: true; secret: string; action?: SetMaintenanceModeDto } | { isMaintenanceMode: false };
export type MemoriesState = {
  /** memories have already been created through this date */
  lastOnThisDayDate: string;
};
export type MediaLocation = { location: string };

export type StorageDeletionState = {
  /** Set while deleting files from storage backends is paused */
  pausedAt?: string;
  dueOriginals?: number;
  limit?: number;
  /** Due originals an administrator approved deleting when they resumed it */
  approvedDueOriginals?: number;
};

/** An export of the originals to the export location, which goes on in chunks */
export interface StorageExportState {
  status: 'running' | 'done' | 'failed' | 'cancelled';
  /** The users whose originals are exported; null for every user */
  userIds: string[] | null;
  startedAt: string;
  finishedAt: string | null;
  /** The last original handled, in the order of the export */
  cursor: { localDateTime: string; id: string } | null;
  total: number;
  exported: number;
  skipped: number;
  failed: number;
  lastError: string | null;
}

export interface SystemMetadata extends Record<SystemMetadataKey, Record<string, any>> {
  [SystemMetadataKey.MemoryKills]: MemoryKillState;
  /** When the admin was last told of each job that failed far more often than usual */
  [SystemMetadataKey.JobHistoryAlerts]: Record<string, string>;
  /** When the admin was last told that an import path of a library could not be read, by library and path */
  [SystemMetadataKey.LibraryUnreachableAlerts]: Record<string, string>;
  /** When the admin was last told that derived files on the local disk can be moved to their backend */
  [SystemMetadataKey.DerivedMigrationReminder]: { notifiedAt: string };
  /** When the admin was last told that jobs wait for space on the local disk */
  [SystemMetadataKey.DiskWaitAlert]: { notifiedAt: string };
  [SystemMetadataKey.AdminOnboarding]: { isOnboarded: boolean };
  [SystemMetadataKey.FacialRecognitionState]: { lastRun?: string };
  [SystemMetadataKey.License]: { licenseKey: string; activationKey: string; activatedAt: Date };
  [SystemMetadataKey.MaintenanceMode]: MaintenanceModeState;
  [SystemMetadataKey.MediaLocation]: MediaLocation;
  /** The rule by which the previews and thumbnails were made (see utils/derived-size.ts) */
  [SystemMetadataKey.DerivedSizeRule]: { version: number };
  [SystemMetadataKey.ReverseGeocodingState]: { lastUpdate?: string; lastImportFileName?: string };
  [SystemMetadataKey.SystemConfig]: DeepPartial<SystemConfig>;
  [SystemMetadataKey.SystemFlags]: DeepPartial<SystemFlags>;
  [SystemMetadataKey.VersionCheckState]: VersionCheckMetadata;
  [SystemMetadataKey.MemoriesState]: MemoriesState;
  [SystemMetadataKey.IntegrityChecksumCheckpoint]: { date?: string };
  [SystemMetadataKey.StorageDeletionState]: StorageDeletionState;
  [SystemMetadataKey.SyncDeleteRetention]: SyncDeleteRetentionState;
  /** The reminders about budgets sent, by backend: `<month>:projected` and `<month>:exceeded` */
  [SystemMetadataKey.StorageBudgetReminders]: Record<string, string[]>;
  [SystemMetadataKey.StorageExportState]: StorageExportState;
  /** When an administrator last downloaded the master keys, for the current key */
  [SystemMetadataKey.StorageMasterKeySaved]: { keyId: string; savedAt: string; userId: string };
  [SystemMetadataKey.MachineLearningModels]: MachineLearningModelsState;
  /** How the jobs of machine learning gave way to its memory, at the last check of a worker of microservices */
  [SystemMetadataKey.MachineLearningBackoff]: {
    level: BackoffLevel;
    checkedAt: string;
    memory: ResourceSample['memory'];
    pressure: ResourceSample['pressure'];
  };
}

export type UserPreferences = {
  albums: {
    defaultAssetOrder: AssetOrder;
  };
  folders: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  memories: {
    enabled: boolean;
    duration: number;
    sidebarWeb: boolean;
  };
  people: {
    enabled: boolean;
    sidebarWeb: boolean;
    minimumFaces: number;
    updateStrategy: PersonUpdateStrategy;
  };
  ratings: {
    enabled: boolean;
  };
  sharedLinks: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  tags: {
    enabled: boolean;
    sidebarWeb: boolean;
  };
  emailNotifications: {
    enabled: boolean;
    albumInvite: boolean;
    albumUpdate: boolean;
  };
  download: {
    archiveSize: number;
    includeEmbeddedVideos: boolean;
  };
  purchase: {
    showSupportBadge: boolean;
    hideBuyButtonUntil: string;
  };
  cast: {
    gCastEnabled: boolean;
  };
  recentlyAdded: {
    sidebarWeb: boolean;
  };
};

export type UserMetadataItem<T extends keyof UserMetadata = UserMetadataKey> = {
  key: T;
  value: UserMetadata[T];
};

export interface UserMetadata extends Record<UserMetadataKey, Record<string, any>> {
  [UserMetadataKey.Preferences]: DeepPartial<UserPreferences>;
  [UserMetadataKey.License]: { licenseKey: string; activationKey: string; activatedAt: string };
  [UserMetadataKey.Onboarding]: { isOnboarded: boolean };
}

export type MaybeDehydrated<T> = T | ShallowDehydrateObject<T>;

export type JSONSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object';

export type JSONSchemaProperty = {
  type: JSONSchemaType;
  description?: string;
  default?: any;
  enum?: string[];
  array?: boolean;
  properties?: Record<string, JSONSchemaProperty>;
  required?: string[];
};

export type ClassConstructor<T> = T extends new (...args: infer R) => infer L
  ? new (...args: R) => L
  : new (...args: any[]) => unknown;

export type ClassConstructorsToInstances<T extends readonly ClassConstructor<unknown>[]> = {
  [K in keyof T]: InstanceType<T[K]> | Mocked<InstanceType<T[K]>>;
};
