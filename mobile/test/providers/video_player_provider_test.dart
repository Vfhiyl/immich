import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/providers/asset_viewer/video_playback_failure.dart';
import 'package:immich_mobile/providers/asset_viewer/video_player_provider.dart';
import 'package:mocktail/mocktail.dart';
import 'package:native_video_player/native_video_player.dart';

class _MockController extends Mock implements NativeVideoPlayerController {}

class _FakeSource extends Fake implements VideoSource {
  @override
  String get path => 'https://photos.example/api/assets/a1/video/playback';
}

/// Tells [failure] of any video
class _FakeDiagnosis extends Fake implements VideoFailureDiagnosis {
  _FakeDiagnosis(this.failure);

  PlaybackFailure failure;
  final diagnosed = <VideoSource?>[];

  @override
  Future<PlaybackFailure> diagnose(VideoSource? source) async {
    diagnosed.add(source);
    return failure;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _MockController controller;
  late VideoPlayerNotifier notifier;
  late _FakeDiagnosis diagnosis;

  setUpAll(() => registerFallbackValue(_FakeSource()));

  setUp(() {
    controller = _MockController();
    when(() => controller.play()).thenAnswer((_) async {});
    when(() => controller.pause()).thenAnswer((_) async {});
    when(() => controller.loadVideoSource(any())).thenAnswer((_) async {});
    when(() => controller.onError).thenReturn(ValueNotifier<String?>('an earlier error'));
    when(() => controller.onPlaybackStatusChanged).thenReturn(ValueNotifier(PlaybackStatus.playing));
    when(() => controller.playbackInfo).thenReturn(
      PlaybackInfo(status: PlaybackStatus.playing, position: 1000, positionFraction: 0.25, speed: 1, volume: 1),
    );
    diagnosis = _FakeDiagnosis((problem: PlaybackProblem.unreadable, status: null, canRetry: false));
    notifier = VideoPlayerNotifier(diagnosis)..attachController(controller);
  });

  test('a video that cannot be played stays failed, rather than buffering for ever', () {
    fakeAsync((async) {
      unawaited(notifier.fail('No source'));
      expect(notifier.state.status, VideoPlaybackStatus.failed);
      expect(notifier.state.failure, isNull, reason: 'not known yet');
      async.flushMicrotasks();
      expect(notifier.state.failure?.problem, PlaybackProblem.unreadable);

      notifier.toggle();
      async.elapse(const Duration(seconds: 2));
      verifyNever(() => controller.play());

      // what the player still tells does not hide it
      notifier.onNativeStatusChanged();
      notifier.onNativePositionChanged();
      expect(notifier.state.status, VideoPlaybackStatus.failed);
    });
  });

  test('a video that the player cannot load fails', () {
    fakeAsync((async) {
      when(() => controller.loadVideoSource(any())).thenThrow(Exception('cannot open'));
      unawaited(notifier.load(_FakeSource()));
      async.elapse(const Duration(seconds: 2));
      expect(notifier.state.status, VideoPlaybackStatus.failed);
    });
  });

  test('buffers only once there is a video to buffer', () {
    fakeAsync((async) {
      // (asked to play before the video is loaded, as when the app comes back to the foreground)
      unawaited(notifier.play());
      async.elapse(const Duration(seconds: 2));
      expect(notifier.state.status, VideoPlaybackStatus.paused);

      unawaited(notifier.load(_FakeSource()));
      async.elapse(const Duration(seconds: 2));
      expect(notifier.state.status, VideoPlaybackStatus.buffering);
    });
  });

  test('loading a video again tries again', () {
    fakeAsync((async) {
      unawaited(notifier.fail('Error playing'));
      async.flushMicrotasks();
      unawaited(notifier.load(_FakeSource()));
      expect(notifier.state.status, isNot(VideoPlaybackStatus.failed));
      expect(notifier.state.failure, isNull);
      // (the player's error is cleared, to be told again should it fail the same way)
      expect(controller.onError.value, isNull);
      async.flushMicrotasks();
    });
  });

  test('tries again, with the play button, where that can help: what is played from the server', () {
    fakeAsync((async) {
      final source = _FakeSource();
      diagnosis.failure = (problem: PlaybackProblem.serverUnreachable, status: null, canRetry: true);
      unawaited(notifier.load(source));
      unawaited(notifier.fail('Error playing'));
      async.flushMicrotasks();
      expect(diagnosis.diagnosed, [source]);
      clearInteractions(controller);

      notifier.toggle();
      async.flushMicrotasks();

      verify(() => controller.loadVideoSource(source)).called(1);
      verify(() => controller.play()).called(1);
      expect(notifier.state.status, isNot(VideoPlaybackStatus.failed));
    });
  });

  test('does not try again where that cannot help', () {
    fakeAsync((async) {
      unawaited(notifier.load(_FakeSource()));
      unawaited(notifier.fail('Error playing'));
      async.flushMicrotasks();
      clearInteractions(controller);

      notifier.toggle();
      async.flushMicrotasks();

      verifyNever(() => controller.loadVideoSource(any()));
      expect(notifier.state.status, VideoPlaybackStatus.failed);
    });
  });
}
