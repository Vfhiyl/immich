import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/repositories/permission.repository.dart';
import 'package:immich_mobile/services/cleanup.service.dart';

/// How assets are removed from the device: in batches, each one confirmed by the system ([systemConfirms]) or not;
/// for good where the device has no trash ([noTrash]: Android 11 and earlier)
typedef DeviceRemovalPlan = ({bool systemConfirms, int batchSize, bool noTrash});

/// What is done to the device's assets: removed (to its trash or for good), or restored from its trash
enum DeviceChange { remove, restore }

/// The assets removed by one request of the system, Android 11 and later: upstream's size (some devices fail larger
/// requests: the list of the assets travels with the request, within Android's limit of a transaction). Whether the
/// system asks to allow each request or not (Immich manages media): either way the system shows its own progress
/// while it carries one out (when it takes over 300 ms, for at least 300 ms), so as few requests as can be
const int _requestBatchAndroid = 2000;

/// iOS: upstream's size (one question for all of them as a rule)
const int _confirmedBatchIos = 10000;

/// Android 10 and earlier: the app removes them itself, the system shows nothing; batches only to tell the progress by
const int _legacyBatch = 500;

/// Removes assets from the device, as the user sees it, wherever they are removed (selection actions, freeing up
/// space, moving to the locked folder). Made as an action starts ([DeviceRemoval.of]): what it needs is read then, as
/// the widget of the action may be gone by the time the assets are removed (they leave the selection with the
/// server's change, or as the device's copies go)
class DeviceRemoval {
  DeviceRemoval.of(BuildContext context, WidgetRef ref)
    : _navigator = Navigator.of(context, rootNavigator: true),
      _permissions = ref.read(permissionRepositoryProvider),
      _cleanupService = ref.read(cleanupServiceProvider);

  final NavigatorState _navigator;
  final DevicePermissionRepository _permissions;
  final CleanupService _cleanupService;

  /// The device's copies [localIds] (to its trash, unless [permanently]), as [run] removes them
  Future<int> removeLocalAssets(
    List<String> localIds, {
    bool permanently = false,
    Future<bool> Function(BuildContext context, DeviceRemovalPlan plan)? confirm,
  }) {
    return run(
      count: localIds.length,
      confirm: confirm,
      remove: (batchSize, onProgress) => _cleanupService.deleteLocalAssets(
        localIds,
        permanently: permanently,
        batchSize: batchSize,
        onProgress: onProgress,
      ),
    );
  }

  /// Removes [count] assets:
  ///  - Android 12 and later, when the system would ask to allow more than one batch and Immich may not manage media:
  ///    first offers that it may (once, in the system settings: the system then asks nothing, as of Google Photos),
  ///    or to go on allowing each batch
  ///  - [confirm]: the app's own question, told how they are removed (when the system does not ask,
  ///    [DeviceRemovalPlan.systemConfirms], the app must)
  ///  - while [remove] runs (with the size of its batches), how many of the [count] are removed, and whether the
  ///    system asks for each batch: the system tells no progress within one
  /// Returns how many were removed
  ///
  /// [change]: what is done to them, as the dialogs tell it (restoring them from the device's trash: the same
  /// requests of the system, the same batches)
  Future<int> run({
    required int count,
    required Future<int> Function(int batchSize, void Function(int removed) onProgress) remove,
    Future<bool> Function(BuildContext context, DeviceRemovalPlan plan)? confirm,
    DeviceChange change = DeviceChange.remove,
  }) async {
    if (count == 0 || !_navigator.mounted) {
      return 0;
    }
    final plan = await _plan(count, change);
    if (plan == null || !_navigator.mounted) {
      return 0;
    }
    if (confirm != null && !await confirm(_navigator.context, plan)) {
      return 0;
    }
    if (!_navigator.mounted) {
      return 0;
    }

    final removed = ValueNotifier(0);
    final batches = (count / plan.batchSize).ceil();
    final route = DialogRoute<void>(
      context: _navigator.context,
      barrierDismissible: false,
      builder: (_) => _RemovalProgress(
        change: change,
        removed: removed,
        count: count,
        confirmedBatch: plan.systemConfirms && batches > 1 ? plan.batchSize : null,
      ),
    );
    // (not awaited: removed below, when the removal ends)
    unawaited(_navigator.push(route));
    try {
      return await remove(plan.batchSize, (value) => removed.value = math.min(value, count));
    } finally {
      // (the notifier is left to the dialog, which may still be built once as it goes)
      if (route.isActive) {
        _navigator.removeRoute(route);
      }
    }
  }

  Future<DeviceRemovalPlan?> _plan(int count, DeviceChange change) async {
    if (!CurrentPlatform.isAndroid) {
      return (systemConfirms: true, batchSize: _confirmedBatchIos, noTrash: false);
    }
    final sdkVersion = await _permissions.getAndroidSdkVersion();
    // Android 10 and earlier: the app removes them itself (legacy storage), the system asks nothing
    if (sdkVersion < 30) {
      return (systemConfirms: false, batchSize: _legacyBatch, noTrash: true);
    }
    // Android 11: the system asks for each batch, there is no way not to
    if (sdkVersion < 31) {
      return (systemConfirms: true, batchSize: _requestBatchAndroid, noTrash: true);
    }
    var managesMedia = await _permissions.hasManageMediaPermission();
    if (!managesMedia && count > _requestBatchAndroid && _navigator.mounted) {
      final choice = await showDialog<bool>(
        context: _navigator.context,
        builder: (_) => _ManageMediaOffer(change: change, count: count, batchSize: _requestBatchAndroid),
      );
      if (choice == null) {
        return null;
      }
      if (choice) {
        managesMedia = await _permissions.requestManageMediaPermission();
      }
    }
    return managesMedia
        ? (systemConfirms: false, batchSize: _requestBatchAndroid, noTrash: false)
        : (systemConfirms: true, batchSize: _requestBatchAndroid, noTrash: false);
  }
}

/// Offers to let Immich manage media, so that the system does not ask to allow each batch: true to, false not to
class _ManageMediaOffer extends StatelessWidget {
  const _ManageMediaOffer({required this.change, required this.count, required this.batchSize});

  final DeviceChange change;
  final int count;
  final int batchSize;

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text(context.t.manage_media_offer_title),
      content: Text(switch (change) {
        DeviceChange.remove => context.t.manage_media_offer_body(
          count: count,
          size: batchSize,
          times: (count / batchSize).ceil(),
        ),
        DeviceChange.restore => context.t.manage_media_offer_body_restore(
          count: count,
          size: batchSize,
          times: (count / batchSize).ceil(),
        ),
      }),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: Text(context.t.manage_media_offer_skip)),
        FilledButton(onPressed: () => Navigator.of(context).pop(true), child: Text(context.t.manage_media_offer_grant)),
      ],
    );
  }
}

class _RemovalProgress extends StatelessWidget {
  const _RemovalProgress({required this.change, required this.removed, required this.count, this.confirmedBatch});

  final DeviceChange change;
  final ValueNotifier<int> removed;
  final int count;

  /// The batch the system asks to allow each of, when it asks more than once
  final int? confirmedBatch;

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      child: AlertDialog(
        title: Text(switch (change) {
          DeviceChange.remove => context.t.device_removal_title,
          DeviceChange.restore => context.t.device_restore_title,
        }),
        content: ValueListenableBuilder<int>(
          valueListenable: removed,
          builder: (context, value, _) => Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(switch (change) {
                DeviceChange.remove => context.t.device_removal_progress(removed: value, count: count),
                DeviceChange.restore => context.t.device_restore_progress(restored: value, count: count),
              }),
              const SizedBox(height: 12),
              LinearProgressIndicator(value: value / count),
              if (confirmedBatch != null) ...[
                const SizedBox(height: 12),
                Text(context.t.device_removal_confirm_each(size: confirmedBatch!), style: context.textTheme.bodySmall),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
