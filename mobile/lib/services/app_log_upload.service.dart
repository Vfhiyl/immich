import 'dart:convert';
import 'dart:io';
import 'dart:isolate';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/foundation.dart';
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

  /// At start: whether an earlier run crashed (CrashReportService), so that the log goes to the server once signed in.
  /// A future, as reading it is not done when the session may already have resumed.
  static Future<bool> crashPending = Future.value(false);

  final ApiService _api;

  const AppLogUploadService(this._api);

  Future<void> send(AppLogReason reason) async {
    final package = await PackageInfo.fromPlatform();
    await upload(reason, await ImmichLogger.export(), device: await _device(), appVersion: package.version);
  }

  /// [text] compressed and sent, again once if the connection failed
  @visibleForTesting
  Future<void> upload(AppLogReason reason, String text, {required String device, required String appVersion}) async {
    final log = await _compressAside(text);
    Future<void> post() => _api.serverInfoApi.createAppLog(
      MultipartFile.fromBytes('log', log, filename: 'immich.log.gz'),
      reason,
      device: device,
      appVersion: appVersion,
    );
    try {
      await post();
    } on ApiException catch (error) {
      // a connection the server closed while it was idle: the client cannot send a body it streamed again itself
      if (error.innerException == null) {
        rethrow;
      }
      _log.info('Sending the log again, as the connection failed', error);
      await post();
    }
  }

  /// After the session resumed: sends the log once if an earlier run crashed
  Future<void> sendAfterCrash() async {
    final crashed = await crashPending;
    crashPending = Future.value(false);
    if (!crashed) {
      return;
    }
    try {
      await send(AppLogReason.crash);
    } catch (error, stack) {
      _log.warning('Could not send the log after a crash', error, stack);
    }
  }

  /// [compress] in another isolate. Static, so that the closure it sends holds the text alone: a closure takes the
  /// context of the function it is in, with all that its other closures capture (as `this` and its native client)
  static Future<Uint8List> _compressAside(String text) => Isolate.run(() => compress(text, maxBytes));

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
