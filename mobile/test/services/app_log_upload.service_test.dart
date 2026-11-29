import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/services/app_log_upload.service.dart';

void main() {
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
