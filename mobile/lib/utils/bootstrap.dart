import 'package:background_downloader/background_downloader.dart';
import 'package:immich_mobile/constants/constants.dart';
import 'package:immich_mobile/data/data_controller.dart';
import 'package:immich_mobile/domain/models/store.model.dart';
import 'package:immich_mobile/domain/services/log.service.dart';
import 'package:immich_mobile/domain/services/store.service.dart';
import 'package:immich_mobile/entities/store.entity.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/infrastructure/repositories/log.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/network.repository.dart';
import 'package:immich_mobile/infrastructure/repositories/settings.repository.dart';
import 'package:immich_mobile/services/api.service.dart';
import 'package:logging/logging.dart';
import 'package:photo_manager/photo_manager.dart';

void configureFileDownloaderNotifications() {
  final t = StaticTranslations.instance;

  // The downloads (photos and videos alike) in one notification, as the backup: how many of how many, a bar of them;
  // then that they finished, or how many failed. Not one for each file: Android shows an app a few dozen notifications
  // at most (25 on Android 10), and drops the others. The text is filled in by the downloader ({numFinished} of the
  // {numTotal} downloads queued, {numFailed}); on iOS a notification whose text changes is posted anew each time, so
  // there it does not tell how far
  final downloads = (
    running: TaskNotification(
      CurrentPlatform.isAndroid
          ? t.download_notification_running(finished: '{numFinished}', queued: '{numTotal}')
          : t.downloading_media,
      '',
    ),
    complete: TaskNotification(t.download_finished, ''),
    error: TaskNotification(
      t.download_notification_failed,
      t.download_notification_failed_count(failed: '{numFailed}'),
    ),
  );
  for (final group in [kDownloadGroupImage, kDownloadGroupVideo]) {
    FileDownloader().configureNotificationForGroup(
      group,
      running: downloads.running,
      complete: downloads.complete,
      error: downloads.error,
      progressBar: true,
      groupNotificationId: kDownloadNotificationGroup,
    );
  }

  FileDownloader().configureNotificationForGroup(
    kManualUploadGroup,
    running: TaskNotification(t.uploading_media, t.backup_background_service_in_progress_notification),
    complete: TaskNotification(t.upload_finished, t.backup_background_service_complete_notification),
    groupNotificationId: kManualUploadGroup,
  );

  FileDownloader().configureNotificationForGroup(
    kBackupGroup,
    running: TaskNotification(t.uploading_media, t.backup_background_service_in_progress_notification),
    complete: TaskNotification(t.upload_finished, t.backup_background_service_complete_notification),
    groupNotificationId: kBackupGroup,
  );
}

abstract final class Bootstrap {
  /// Initalize the base data system. Sets up primary/logging DBs, the [ApiService], and the settings store
  ///
  /// `disableStoreWatching` prevents continually updating the setting store's cache on change
  static Future<(DataController, ApiService)> initDomain({
    bool shouldBufferLogs = true,
    bool disableStoreWatching = false,
  }) async {
    await NetworkRepository.init();

    final apiService = ApiService();
    final (dataController, loggerDatabaseWasRecreated) = await DataController.init(
      apiClient: apiService.apiClient,
      disableStoreWatching: disableStoreWatching,
    );

    final settingsRepo = await SettingsRepository.ensureInitialized(dataController.db);

    // TODO(rewrite): This is bad DB coupling and should be removed
    final endpoint = Store.tryGet(StoreKey.serverEndpoint);
    if (endpoint != null && endpoint.isNotEmpty) {
      apiService.setEndpoint(endpoint);
    }

    // Take DataController's logging DB and register it with the logging service
    await LogService.init(
      logRepository: LogRepository(dataController.logDb),
      settingsRepository: settingsRepo,
      storeService: StoreService.I,
      shouldBuffer: shouldBufferLogs,
    );

    if (loggerDatabaseWasRecreated) {
      Logger('bootstrap:initLogger').warning('Logs database was corrupt and has been recreated');
    }

    // TODO: Remove once all asset operations are migrated to Native APIs
    await PhotoManager.setIgnorePermissionCheck(true);
    return (dataController, apiService);
  }
}
