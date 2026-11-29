import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' show MultipartFile;
import 'package:immich_mobile/services/api.service.dart';
import 'package:immich_mobile/services/app_log_upload.service.dart';
import 'package:mocktail/mocktail.dart';
import 'package:openapi/api.dart';

import '../api.mocks.dart';

/// As the real one, it holds what cannot go to another isolate (a native client): the log must be compressed there
/// without it
class _ApiService extends Mock implements ApiService {
  final port = RawReceivePort();
}

void main() {
  group('AppLogUploadService.upload', () {
    late _ApiService api;
    late MockServerApi server;
    final sent = <List<int>>[];

    setUpAll(() {
      registerFallbackValue(MultipartFile.fromBytes('log', const []));
      registerFallbackValue(AppLogReason.manual);
    });

    setUp(() {
      sent.clear();
      api = _ApiService();
      server = MockServerApi();
      when(() => api.serverInfoApi).thenReturn(server);
    });

    tearDown(() => api.port.close());

    Future<void> createAppLog(Invocation invocation) async {
      final file = invocation.positionalArguments[0] as MultipartFile;
      sent.add(await file.finalize().expand((chunk) => chunk).toList());
    }

    test('compresses the log away from the service, and sends it', () async {
      when(
        () => server.createAppLog(
          any(),
          any(),
          device: any(named: 'device'),
          appVersion: any(named: 'appVersion'),
        ),
      ).thenAnswer(createAppLog);

      await AppLogUploadService(api).upload(AppLogReason.crash, 'the log\n', device: 'Pixel', appVersion: '3.4.2-1');

      verify(() => server.createAppLog(any(), AppLogReason.crash, device: 'Pixel', appVersion: '3.4.2-1')).called(1);
      expect(utf8.decode(gzip.decode(sent.single)), 'the log\n');
    });

    test('sends it again once when the connection failed', () async {
      var calls = 0;
      when(
        () => server.createAppLog(
          any(),
          any(),
          device: any(named: 'device'),
          appVersion: any(named: 'appVersion'),
        ),
      ).thenAnswer((invocation) async {
        if (calls++ == 0) {
          throw ApiException.withInner(400, 'HTTP connection failed', const SocketException('closed'), null);
        }
        await createAppLog(invocation);
      });

      await AppLogUploadService(api).upload(AppLogReason.manual, 'the log\n', device: 'Pixel', appVersion: '3.4.2-1');

      expect(calls, 2);
      expect(utf8.decode(gzip.decode(sent.single)), 'the log\n');
    });

    test('does not send again what the server refused', () async {
      when(
        () => server.createAppLog(
          any(),
          any(),
          device: any(named: 'device'),
          appVersion: any(named: 'appVersion'),
        ),
      ).thenThrow(ApiException(413, 'too large'));

      await expectLater(
        AppLogUploadService(api).upload(AppLogReason.manual, 'the log\n', device: 'Pixel', appVersion: '3.4.2-1'),
        throwsA(isA<ApiException>()),
      );
      verify(
        () => server.createAppLog(
          any(),
          any(),
          device: any(named: 'device'),
          appVersion: any(named: 'appVersion'),
        ),
      ).called(1);
    });
  });

  group('AppLogUploadService.compress', () {
    test('sends the whole log compressed, as gzip', () {
      final log = '${List.generate(20000, (index) => 'Info 12:00:00 Backup: uploaded asset $index').join('\n')}\n';

      final sent = AppLogUploadService.compress(log, 4 * 1024 * 1024);

      expect(utf8.decode(gzip.decode(sent)), log);
      // a log is text that repeats itself: a fraction of it
      expect(sent.length, lessThan(utf8.encode(log).length / 5));
    });

    test('sends the newest lines of a log that would not fit', () {
      // lines that hardly compress
      final random = Random(1);
      final log =
          '${List.generate(2000, (index) => 'line $index ${base64.encode(List.generate(300, (_) => random.nextInt(256)))}').join('\n')}\n';

      final sent = AppLogUploadService.compress(log, 100 * 1024);

      expect(sent.length, lessThanOrEqualTo(100 * 1024));
      final text = utf8.decode(gzip.decode(sent));
      expect(text, startsWith('line 0 '));
      expect(text, endsWith('… (older lines left out)\n'));
      expect(text.length, greaterThan(50 * 1024));
    });
  });

  group('AppLogUploadService.truncate', () {
    test('sends a log that fits as it is', () {
      expect(AppLogUploadService.truncate('newest\nolder\n', 100), 'newest\nolder\n');
    });

    test('keeps the newest lines, whole, within the bytes', () {
      final log = '${List.generate(100, (index) => 'line $index ✓').join('\n')}\n';

      final sent = AppLogUploadService.truncate(log, 200);

      expect(utf8.encode(sent).length, lessThanOrEqualTo(200 + 30));
      expect(sent, startsWith('line 0 ✓\nline 1 ✓\n'));
      expect(sent, endsWith('… (older lines left out)\n'));
      // no line cut in two, no character either
      final lines = sent.split('\n').where((line) => line.startsWith('line'));
      expect(lines, everyElement(matches(RegExp(r'^line \d+ ✓$'))));
    });
  });
}
