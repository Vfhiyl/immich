import 'package:pigeon/pigeon.dart';

@ConfigurePigeon(
  PigeonOptions(
    dartOut: 'lib/platform/backup_notification_api.g.dart',
    kotlinOut: 'android/app/src/main/kotlin/app/alextran/immich/background/BackupNotification.g.kt',
    kotlinOptions: KotlinOptions(package: 'app.alextran.immich.background', includeErrorClass: false),
    dartOptions: DartOptions(),
    dartPackageName: 'immich_mobile',
  ),
)
/// The state of the backup in the notification bar (Android)
@HostApi()
abstract class BackupNotificationApi {
  /// While the backup runs: a notification the user cannot dismiss (that of the background work or of the job that
  /// keeps the backup going, when one runs), with a bar of [progress] of [max] (none when [max] is 0)
  void showRunning(String title, String body, int progress, int max);

  /// When it ended (done, failed, paused): a notification the user can dismiss, in place of the running one
  void showEnded(String title, String body);

  /// No backup runs and there is nothing to tell
  void dismissRunning();
}
