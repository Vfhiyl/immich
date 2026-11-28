import 'dart:convert';
import 'dart:io';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:immich_mobile/services/api.service.dart';
import 'package:immich_mobile/services/immich_logger.service.dart';
import 'package:logging/logging.dart';
import 'package:openapi/api.dart';
import 'package:package_info_plus/package_info_plus.dart';

/// Sends the log of the app to the server, for its administrators: when the user asks (also when the server is hidden
/// from them, as after a sign-in with a QR code, where they cannot see the log), and by itself after a crash
class AppLogUploadService {
  /// The most of the log that is sent (its newest part): the server takes up to 8 MiB of text
  static const maxBytes = 6 * 1024 * 1024;

  static final _log = Logger('AppLogUpload');

  /// Set at start when an earlier run crashed, so that the log goes to the server once signed in
  static bool crashPending = false;

  final ApiService _api;

  const AppLogUploadService(this._api);

  Future<void> send(AppLogReason reason) async {
    final log = truncate(await ImmichLogger.export(), maxBytes);
    final package = await PackageInfo.fromPlatform();
    await _api.serverInfoApi.createAppLog(
      AppLogCreateDto(
        reason: reason,
        device: Optional.present(await _device()),
        appVersion: Optional.present(package.version),
        log: log,
      ),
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
