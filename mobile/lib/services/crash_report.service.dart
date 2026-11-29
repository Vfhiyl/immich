import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:immich_mobile/platform/crash_report_api.g.dart';
import 'package:immich_mobile/services/app_log_upload.service.dart';
import 'package:logging/logging.dart';

/// Writes into the app's log how earlier runs ended badly (on Android: uncaught Java exceptions, native crashes,
/// ANRs, kills by the system), which the app could not log as it died. Dart errors are logged as they happen.
class CrashReportService {
  static final _log = Logger('CrashReport');

  const CrashReportService._();

  /// Logs the earlier crashes; whether there were any is `AppLogUploadService.crashPending` at once, for the log to
  /// go to the server once the session resumes, which may be before they are read
  static Future<void> recordEarlierCrashes([CrashReportApi? api, @visibleForTesting bool? android]) {
    final recorded = _recordEarlierCrashes(api, android ?? Platform.isAndroid);
    AppLogUploadService.crashPending = recorded;
    return recorded;
  }

  static Future<bool> _recordEarlierCrashes(CrashReportApi? api, bool android) async {
    if (!android) {
      return false;
    }
    try {
      final reports = await (api ?? CrashReportApi()).takeCrashReports();
      for (final report in reports) {
        final at = DateTime.fromMillisecondsSinceEpoch(report.timestamp).toLocal();
        _log.severe('${report.title} (earlier run, at ${at.toIso8601String()})', report.details);
      }
      return reports.isNotEmpty;
    } catch (error, stack) {
      _log.warning('Could not read how earlier runs ended', error, stack);
      return false;
    }
  }

  /// Debug builds: an uncaught Dart error when asked (see DebugHooks on Android), to test that it is logged
  static void listenForTestCrashes() {
    if (!kDebugMode) {
      return;
    }
    const MethodChannel('immich/debug').setMethodCallHandler((call) async {
      if (call.method == 'crash') {
        unawaited(Future<void>(() => throw StateError('Test of a Dart error')));
      }
    });
  }
}
