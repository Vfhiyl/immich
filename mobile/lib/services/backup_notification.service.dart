import 'dart:async';

import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/platform/backup_notification_api.g.dart';
import 'package:logging/logging.dart';

final backupNotificationServiceProvider = Provider((_) => BackupNotificationService(BackupNotificationApi()));

/// The state of a backup in the notification bar (Android), whichever runs it: the app while it is open, or the
/// background worker. While it runs, a notification the user cannot dismiss: how many files are backed up of how many,
/// what is uploading, how many wait for Wi-Fi or failed. When it ends, one the user can dismiss: done, failed, paused
/// (stopped with files left), or waiting for Wi-Fi (the settings do not allow mobile data for the files left)
class BackupNotificationService {
  BackupNotificationService(this._api, {bool? isEnabled}) : _isEnabled = isEnabled ?? CurrentPlatform.isAndroid;

  final BackupNotificationApi _api;
  final bool _isEnabled;
  final _log = Logger('BackupNotificationService');

  /// Often enough to show the backup moving, well within the updates Android accepts of an app (a few a second)
  static const _interval = Duration(seconds: 1);

  bool _isRunning = false;
  int _total = 0;
  int _waitingForWifi = 0;
  int _failed = 0;
  final _done = <String>{};
  final _uploading = <String, ({String filename, double progress})>{};
  final _shown = Stopwatch();

  /// A backup starts, of [total] files (those waiting for Wi-Fi among them). Shown with how many of them wait for
  /// Wi-Fi, told next ([waitingForWifi]): Android drops the updates of an app beyond a few a second
  void start(int total) {
    _isRunning = true;
    _total = total;
    _waitingForWifi = 0;
    _failed = 0;
    _done.clear();
    _uploading.clear();
    _shown
      ..stop()
      ..reset();
  }

  /// How many of the files wait for Wi-Fi: at the start, and as files are skipped for it once Wi-Fi is lost
  void waitingForWifi(int count) {
    if (_isRunning && (count != _waitingForWifi || !_shown.isRunning)) {
      final wasWaiting = _waitingForWifi > 0;
      _waitingForWifi = count;
      _show(force: !_shown.isRunning || (count > 0 && !wasWaiting));
    }
  }

  void progress(String id, String filename, int bytes, int totalBytes) {
    if (!_isRunning || _done.contains(id)) {
      return;
    }
    final isNew = !_uploading.containsKey(id);
    _uploading[id] = (filename: filename, progress: totalBytes > 0 ? (bytes / totalBytes).clamp(0.0, 1.0) : 0.0);
    _show(force: isNew && _uploading.length == 1);
  }

  void success(String id) {
    if (_isRunning && _done.add(id)) {
      _uploading.remove(id);
      _show();
    }
  }

  void failure(String id) {
    if (_isRunning && _done.add(id)) {
      _failed++;
      _uploading.remove(id);
      _show();
    }
  }

  /// The backup ended, by itself or stopped. [silently]: the user stopped it (turned backup off, or changed what it
  /// backs up, to start again), nothing to tell
  void finish({bool silently = false}) {
    if (!_isRunning) {
      return;
    }
    _isRunning = false;
    _shown.stop();
    if (silently) {
      return _call(_api.dismissRunning);
    }
    final t = StaticTranslations.instance;
    final uploaded = _done.length - _failed;
    final left = _left;
    if (uploaded == 0 && _failed == 0 && left == 0 && _waitingForWifi == 0) {
      return _call(_api.dismissRunning);
    }
    final title = left > 0
        ? t.backup_notification_paused
        : _waitingForWifi > 0
        ? t.backup_notification_waiting_wifi
        : _failed > 0
        ? t.backup_notification_failed
        : t.backup_notification_done;
    final body = [
      if (uploaded > 0) t.backup_notification_uploaded(count: uploaded),
      if (_failed > 0) t.backup_notification_failed_count(count: _failed),
      if (left > 0) t.backup_notification_paused_left(count: left),
      if (_waitingForWifi > 0) t.backup_notification_waiting_wifi_left(count: _waitingForWifi),
    ].join(' · ');
    _call(() => _api.showEnded(title, body));
  }

  /// The files to back up now (not waiting for Wi-Fi)
  int get _uploadable => (_total - _waitingForWifi).clamp(0, _total);

  /// Those of them not done yet
  int get _left => (_uploadable - _done.length).clamp(0, _uploadable);

  void _show({bool force = false}) {
    if (!_isRunning || _total == 0) {
      return;
    }
    if (!force && _shown.isRunning && _shown.elapsed < _interval) {
      return;
    }
    _shown
      ..reset()
      ..start();
    final t = StaticTranslations.instance;
    final uploadable = _uploadable;
    final done = _done.length.clamp(0, uploadable);
    final current = _uploading.values.isEmpty ? null : _uploading.values.first.filename;
    final body = [
      t.backup_notification_left(count: _left),
      if (current != null) t.backup_notification_uploading(filename: current),
      if (_waitingForWifi > 0) t.backup_notification_waiting_wifi_count(count: _waitingForWifi),
      if (_failed > 0) t.backup_notification_failed_count(count: _failed),
    ].join(' · ');
    // in thousandths of a file, so that a large file moves the bar while it uploads
    final partial = _uploading.values.fold(0.0, (sum, item) => sum + item.progress);
    final max = uploadable * 1000;
    final progress = ((done + partial) * 1000).round().clamp(0, max);
    final title = uploadable == 0
        ? t.backup_notification_waiting_wifi
        : t.backup_notification_running(done: done, total: uploadable);
    _call(() => _api.showRunning(title, body, progress, max));
  }

  void _call(Future<void> Function() call) {
    if (!_isEnabled) {
      return;
    }
    unawaited(
      call().catchError((Object error, StackTrace stackTrace) {
        _log.warning('Could not show the state of the backup', error, stackTrace);
      }),
    );
  }
}
