import 'package:pigeon/pigeon.dart';

@ConfigurePigeon(
  PigeonOptions(
    dartOut: 'lib/platform/crash_report_api.g.dart',
    kotlinOut: 'android/app/src/main/kotlin/app/alextran/immich/crash/CrashReport.g.kt',
    kotlinOptions: KotlinOptions(package: 'app.alextran.immich.crash'),
    dartOptions: DartOptions(),
    dartPackageName: 'immich_mobile',
  ),
)
/// How an earlier run of the app ended badly: an uncaught Java exception, a native crash, not responding (ANR), or
/// killed by the system
class CrashReport {
  /// java, native, anr, low-memory, killed
  final String kind;

  /// When the process died, milliseconds since the epoch
  final int timestamp;
  final String title;

  /// The stack (Java), the signal and backtrace (native), the threads (ANR), or the memory it had
  final String details;

  const CrashReport({required this.kind, required this.timestamp, required this.title, required this.details});
}

@HostApi()
abstract class CrashReportApi {
  /// The reports since this was last called (each once), the oldest first
  List<CrashReport> takeCrashReports();
}
