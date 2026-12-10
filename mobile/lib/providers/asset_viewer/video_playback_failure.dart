import 'dart:async';
import 'dart:io';

import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:immich_mobile/infrastructure/repositories/network.repository.dart';
import 'package:native_video_player/native_video_player.dart';

/// Why a video cannot be played, as far as the app can tell it, for the user to know what to do
enum PlaybackProblem {
  /// not told apart (the player says what failed in words of its own, no code)
  unknown,

  /// the device has no network
  offline,

  /// the device has a network, but the server does not answer
  serverUnreachable,

  /// the server has no file for it (404)
  notOnServer,

  /// the server answers with another error ([PlaybackFailure.status])
  serverError,

  /// its file on the device cannot be read (gone, or not to be opened)
  unreadable,

  /// what was read cannot be played by the device (its format, its codec)
  unsupported,
}

/// A video's failure: its [problem], the HTTP [status] of a [PlaybackProblem.serverError], and whether trying again
/// can help ([canRetry]: what is played from the server)
typedef PlaybackFailure = ({PlaybackProblem problem, int? status, bool canRetry});

final videoFailureDiagnosisProvider = Provider((ref) => VideoFailureDiagnosis());

/// Tells why a video failed from what can be checked once it did: the player itself only gives a message of its own
/// (no code). For a video from the server: whether the device has a network at all ([isOffline]: the radio, as
/// connectivity_plus tells it), then how the server answers a request of its first byte ([client], the app's, with
/// the video's headers), as the player asked it
class VideoFailureDiagnosis {
  VideoFailureDiagnosis({Future<bool> Function()? isOffline, http.Client Function()? client})
    : _isOffline = isOffline ?? _radioOff,
      _client = client ?? (() => NetworkRepository.client);

  final Future<bool> Function() _isOffline;
  final http.Client Function() _client;

  static const _timeout = Duration(seconds: 10);

  // (none only when there is no connection at all)
  static Future<bool> _radioOff() async => (await Connectivity().checkConnectivity()).contains(ConnectivityResult.none);

  /// Why [source] (null: none could be made of the video's file) failed to play
  Future<PlaybackFailure> diagnose(VideoSource? source) async {
    if (source == null) {
      return (problem: PlaybackProblem.unreadable, status: null, canRetry: false);
    }
    if (source.type != VideoSourceType.network) {
      return (problem: await _localProblem(source.path), status: null, canRetry: false);
    }

    if (await _isOffline()) {
      return (problem: PlaybackProblem.offline, status: null, canRetry: true);
    }
    final int status;
    try {
      status = await _firstByteStatus(Uri.parse(source.path), source.headers);
    } catch (_) {
      // (no answer: refused, timed out, its certificate not trusted...)
      return (problem: PlaybackProblem.serverUnreachable, status: null, canRetry: true);
    }
    return switch (status) {
      // the server gives it: the device cannot play what it gave
      >= 200 && < 300 => (problem: PlaybackProblem.unsupported, status: null, canRetry: true),
      404 => (problem: PlaybackProblem.notOnServer, status: null, canRetry: true),
      _ => (problem: PlaybackProblem.serverError, status: status, canRetry: true),
    };
  }

  /// A file of the device (by path) that is still there was read, not played; a content URI cannot be checked here
  static Future<PlaybackProblem> _localProblem(String path) async {
    final uri = Uri.tryParse(path);
    if (uri == null || uri.scheme == 'content') {
      return PlaybackProblem.unknown;
    }
    final file = uri.scheme == 'file' ? File.fromUri(uri) : File(path);
    // ignore: avoid_slow_async_io
    return await file.exists() ? PlaybackProblem.unsupported : PlaybackProblem.unreadable;
  }

  /// The status of the server's answer to a request of the first byte of [uri] (not reading the rest, should it send
  /// all)
  Future<int> _firstByteStatus(Uri uri, Map<String, String>? headers) async {
    final request = http.Request('GET', uri)
      ..headers.addAll(headers ?? const {})
      ..headers['Range'] = 'bytes=0-0';
    final response = await _client().send(request).timeout(_timeout);
    unawaited(response.stream.listen(null).cancel());
    return response.statusCode;
  }
}
