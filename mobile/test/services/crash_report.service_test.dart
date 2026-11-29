import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/platform/crash_report_api.g.dart';
import 'package:immich_mobile/services/app_log_upload.service.dart';
import 'package:immich_mobile/services/crash_report.service.dart';

class _SlowCrashReportApi extends CrashReportApi {
  final reports = Completer<List<CrashReport>>();

  @override
  Future<List<CrashReport>> takeCrashReports() => reports.future;
}

void main() {
  test('tells at once that the log is to be sent after a crash, before the reports are read', () async {
    final api = _SlowCrashReportApi();

    final recorded = CrashReportService.recordEarlierCrashes(api, true);
    // the session resumes before the platform answers (as on a phone): it waits for the answer
    final pending = AppLogUploadService.crashPending;
    api.reports.complete([CrashReport(kind: 'java', timestamp: 0, title: 'The app crashed', details: '')]);

    expect(await pending, isTrue);
    await recorded;
  });

  test('tells that no log is to be sent when no earlier run crashed', () async {
    final api = _SlowCrashReportApi()..reports.complete([]);

    await CrashReportService.recordEarlierCrashes(api, true);

    expect(await AppLogUploadService.crashPending, isFalse);
  });
}
