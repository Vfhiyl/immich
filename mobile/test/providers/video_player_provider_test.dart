import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/providers/asset_viewer/video_player_provider.dart';
import 'package:mocktail/mocktail.dart';
import 'package:native_video_player/native_video_player.dart';

class _MockController extends Mock implements NativeVideoPlayerController {}

class _FakeSource extends Fake implements VideoSource {}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _MockController controller;
  late VideoPlayerNotifier notifier;

  setUpAll(() => registerFallbackValue(_FakeSource()));

  setUp(() {
    controller = _MockController();
    when(() => controller.play()).thenAnswer((_) async {});
    when(() => controller.pause()).thenAnswer((_) async {});
    when(() => controller.loadVideoSource(any())).thenAnswer((_) async {});
    when(() => controller.onPlaybackStatusChanged).thenReturn(ValueNotifier(PlaybackStatus.playing));
    when(() => controller.playbackInfo).thenReturn(
      PlaybackInfo(status: PlaybackStatus.playing, position: 1000, positionFraction: 0.25, speed: 1, volume: 1),
    );
    notifier = VideoPlayerNotifier()..attachController(controller);
  });

  test('a video that cannot be played stays failed, rather than buffering for ever', () {
    fakeAsync((async) {
      notifier.fail('No source');
      expect(notifier.state.status, VideoPlaybackStatus.failed);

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
      notifier.fail('Error playing');
      unawaited(notifier.load(_FakeSource()));
      expect(notifier.state.status, isNot(VideoPlaybackStatus.failed));
      async.flushMicrotasks();
    });
  });
}
