import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:http/http.dart' show MultipartFile;
import 'package:immich_mobile/services/api.service.dart';
import 'package:immich_mobile/services/immich_logger.service.dart';
import 'package:logging/logging.dart';
import 'package:openapi/api.dart';
import 'package:package_info_plus/package_info_plus.dart';

/// Sends the log of the app to the server, for its administrators: when the user asks (also when the server is hidden
/// from them, as after a sign-in with a QR code, where they cannot see the log), and by itself after a crash
class AppLogUploadService {
  /// The most that is sent, compressed (the newest part of the log): what the server takes (APP_LOG_MAX_BYTES)
  static const maxBytes = 4 * 1024 * 1024;

  static final _log = Logger('AppLogUpload');

  /// Set at start when an earlier run crashed, so that the log goes to the server once signed in
  static bool crashPending = false;

  final ApiService _api;

  const AppLogUploadService(this._api);

  Future<void> send(AppLogReason reason) async {
    final text = await ImmichLogger.export();
    final log = await Isolate.run(() => compress(text, maxBytes));
    final package = await PackageInfo.fromPlatform();
    await _api.serverInfoApi.createAppLog(
      MultipartFile.fromBytes('log', log, filename: 'immich.log.gz'),
      reason,
      device: await _device(),
      appVersion: package.version,
    );
  }

  /// After the session resumed: sends the log once if an earlier run crashed
  Future<void> sendAfterCrash() async {
    if (!crashPending) {
      return;
    }
    crashPending = false;
    try {
      await send(AppLogReason.crash);
    } catch (error, stack) {
      _log.warning('Could not send the log after a crash', error, stack);
    }
  }

  /// [log] compressed with gzip, within [maxBytes]: the whole of it as a rule (a log compresses to about a tenth),
  /// else its newest part
  static Uint8List compress(String log, int maxBytes) {
    var text = log;
    while (true) {
      final compressed = Uint8List.fromList(gzip.encode(utf8.encode(text)));
      if (compressed.length <= maxBytes) {
        return compressed;
      }
      // as much of the text as would fit at the ratio it compressed at, with a margin
      final textBytes = utf8.encode(text).length;
      text = truncate(text, (textBytes * maxBytes / compressed.length * 0.9).floor());
    }
  }

  /// The newest part of [log] (which starts with the newest line) within [maxBytes] of UTF-8
  static String truncate(String log, int maxBytes) {
    final bytes = utf8.encode(log);
    if (bytes.length <= maxBytes) {
      return log;
    }
    // cut at a line, which keeps the characters whole
    final cut = log.lastIndexOf('\n', utf8.decode(bytes.sublist(0, maxBytes), allowMalformed: true).length - 1);
    return '${log.substring(0, cut < 0 ? 0 : cut + 1)}… (older lines left out)\n';
  }

  static Future<String> _device() async {
    final plugin = DeviceInfoPlugin();
    if (Platform.isAndroid) {
      final info = await plugin.androidInfo;
      return '${info.manufacturer} ${info.model} (Android ${info.version.release})';
    }
    if (Platform.isIOS) {
      final info = await plugin.iosInfo;
      return '${info.utsname.machine} (iOS ${info.systemVersion})';
    }
    return Platform.operatingSystem;
  }
}
