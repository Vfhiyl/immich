import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/services/app_log_upload.service.dart';

void main() {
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
