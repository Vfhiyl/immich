import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/platform/backup_notification_api.g.dart';
import 'package:immich_mobile/services/backup_notification.service.dart';
import 'package:mocktail/mocktail.dart';

class MockBackupNotificationApi extends Mock implements BackupNotificationApi {}

void main() {
  late MockBackupNotificationApi api;
  late BackupNotificationService sut;

  setUp(() {
    api = MockBackupNotificationApi();
    when(() => api.showRunning(any(), any(), any(), any())).thenAnswer((_) async {});
    when(() => api.showEnded(any(), any())).thenAnswer((_) async {});
    when(() => api.dismissRunning()).thenAnswer((_) async {});
    sut = BackupNotificationService(api, isEnabled: true);
  });

  ({int progress, int max}) lastRunning() {
    final call = verify(() => api.showRunning(any(), any(), captureAny(), captureAny()));
    final captured = call.captured;
    return (progress: captured[captured.length - 2] as int, max: captured.last as int);
  }

  test('shows how far the backup is, a large file moving the bar while it uploads', () async {
    sut.start(4);
    verifyNever(() => api.showRunning(any(), any(), any(), any()));
    sut.waitingForWifi(0);
    expect(lastRunning(), (progress: 0, max: 4000));

    await Future<void>.delayed(const Duration(milliseconds: 1100));
    sut.progress('a', 50, 100);
    expect(lastRunning(), (progress: 500, max: 4000));
  });

  test('does not show every update: Android drops those beyond a few a second', () {
    sut.start(3);
    sut.waitingForWifi(0);
    sut.progress('a', 10, 100);
    for (var i = 0; i < 100; i++) {
      sut.progress('a', 10 + i, 200);
    }
    sut.success('a');
    // only the first at once, the rest at most once a second
    verify(() => api.showRunning(any(), any(), any(), any())).called(1);
  });

  test('those waiting for Wi-Fi are not part of the bar', () {
    sut.start(10);
    sut.waitingForWifi(4);
    expect(lastRunning(), (progress: 0, max: 6000));
  });

  test('ends with a notification the user can dismiss', () {
    sut.start(2);
    sut.waitingForWifi(0);
    sut.success('a');
    sut.failure('b');
    sut.finish();
    verify(() => api.showEnded(any(), any())).called(1);
    verifyNever(() => api.dismissRunning());
    clearInteractions(api);

    // nothing more once it ended
    sut.success('c');
    sut.finish();
    verifyZeroInteractions(api);
  });

  test('a backup that stopped with files left ends paused', () {
    sut.start(5);
    sut.waitingForWifi(0);
    sut.success('a');
    sut.finish();
    final body = verify(() => api.showEnded(any(), captureAny())).captured.single as String;
    expect(body, contains('backup_notification_paused_left'));
  });

  test('a backup with nothing to do tells nothing', () {
    sut.start(0);
    sut.waitingForWifi(0);
    sut.finish();
    verify(() => api.dismissRunning()).called(1);
    verifyNever(() => api.showRunning(any(), any(), any(), any()));
    verifyNever(() => api.showEnded(any(), any()));
  });

  test('a backup of files that all wait for Wi-Fi ends waiting for it', () {
    sut.start(3);
    sut.waitingForWifi(3);
    sut.finish();
    final body = verify(() => api.showEnded(any(), captureAny())).captured.single as String;
    expect(body, contains('backup_notification_waiting_wifi_left'));
    expect(body, isNot(contains('backup_notification_paused_left')));
  });

  test('a backup the user stopped goes without telling that it paused', () {
    sut.start(5);
    sut.waitingForWifi(0);
    sut.success('a');
    sut.finish(silently: true);
    verify(() => api.dismissRunning()).called(1);
    verifyNever(() => api.showEnded(any(), any()));
  });
}
