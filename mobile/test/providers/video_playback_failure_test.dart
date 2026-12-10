import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:immich_mobile/providers/asset_viewer/video_playback_failure.dart';
import 'package:native_video_player/native_video_player.dart';

const _url = 'https://photos.example/api/assets/a1/video/playback';

VideoSource _network() =>
    VideoSource(path: _url, type: VideoSourceType.network, headers: const {'x-immich-user-token': 't'});

void main() {
  late List<http.Request> requests;

  VideoFailureDiagnosis diagnosis({bool offline = false, Future<http.Response> Function(http.Request)? answer}) =>
      VideoFailureDiagnosis(
        isOffline: () async => offline,
        client: () => MockClient((request) {
          requests.add(request);
          return answer?.call(request) ?? Future.value(http.Response('', 206));
        }),
      );

  setUp(() => requests = []);

  test('a server video on a device with no network: offline, without asking the server', () async {
    final failure = await diagnosis(offline: true).diagnose(_network());

    expect(failure, (problem: PlaybackProblem.offline, status: null, canRetry: true));
    expect(requests, isEmpty);
  });

  test('a server that does not answer: unreachable', () async {
    final failure = await diagnosis(answer: (_) => throw const SocketException('refused')).diagnose(_network());

    expect(failure.problem, PlaybackProblem.serverUnreachable);
    expect(failure.canRetry, isTrue);
  });

  test('asks the server for the first byte of the video, as the player did (its headers)', () async {
    final failure = await diagnosis().diagnose(_network());

    expect(failure.problem, PlaybackProblem.unsupported, reason: 'the server gives it: the device cannot play it');
    final request = requests.single;
    expect(request.url.toString(), _url);
    expect(request.headers['Range'], 'bytes=0-0');
    expect(request.headers['x-immich-user-token'], 't');
  });

  test('tells a file the server does not have from another error of the server', () async {
    final missing = await diagnosis(answer: (_) async => http.Response('', 404)).diagnose(_network());
    final error = await diagnosis(answer: (_) async => http.Response('', 500)).diagnose(_network());

    expect(missing.problem, PlaybackProblem.notOnServer);
    expect(error, (problem: PlaybackProblem.serverError, status: 500, canRetry: true));
  });

  test('a file of the device: unreadable when there is none, else not playable; not to be tried again', () async {
    final dir = await Directory.systemTemp.createTemp('video_failure');
    addTearDown(() => dir.delete(recursive: true));
    final file = File('${dir.path}/v.mp4')..writeAsBytesSync([0]);

    Future<PlaybackFailure> local(String path) =>
        diagnosis().diagnose(VideoSource(path: path, type: VideoSourceType.file, headers: const {}));

    expect(await local(file.uri.toString()), (problem: PlaybackProblem.unsupported, status: null, canRetry: false));
    expect((await local('${dir.uri}gone.mp4')).problem, PlaybackProblem.unreadable);
    expect((await local('content://media/external/video/media/7')).problem, PlaybackProblem.unknown);
    expect((await diagnosis().diagnose(null)).problem, PlaybackProblem.unreadable);
    expect(requests, isEmpty);
  });
}
