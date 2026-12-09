import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/constants/enums.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.dart';
import 'package:immich_mobile/presentation/widgets/device_removal.dart';
import 'package:immich_mobile/providers/device_trash.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/infrastructure/toast.provider.dart';
import 'package:immich_mobile/utils/error_handler.dart';
import 'package:immich_mobile/widgets/common/confirm_dialog.dart';

/// The selected (or viewed) assets of the device's trash
final _stateProvider = Provider.family.autoDispose<List<String>?, ActionSource>((ref, source) {
  if (ref.watch(timelineServiceProvider.select((service) => service.origin)) != TimelineOrigin.deviceTrash) {
    return null;
  }
  final ids = ref.watch(assetsActionProvider(source)).local().map((asset) => asset.id).toList(growable: false);
  return ids.isEmpty ? null : ids;
}, dependencies: [assetsActionProvider, timelineServiceProvider]);

/// Restores the selected assets of the device's trash
class RestoreDeviceTrashAction extends AssetActionBuilder {
  const RestoreDeviceTrashAction({required super.source});

  @override
  ActionItem? create(BuildContext context, WidgetRef ref) {
    if (!ref.watch(_stateProvider(source).select((ids) => ids != null))) {
      return null;
    }
    return .new(
      icon: Icons.history_rounded,
      label: context.t.restore,
      onAction: () async {
        final ids = ref.read(_stateProvider(source));
        if (ids == null) {
          return;
        }
        final clearSelection = ref.read(clearSelectionProvider(source));
        if (await restoreFromDeviceTrash(context, ref, ids) > 0) {
          clearSelection();
        }
      },
    );
  }
}

/// Deletes the selected assets of the device's trash for good
class DeleteDeviceTrashAction extends AssetActionBuilder {
  const DeleteDeviceTrashAction({required super.source});

  @override
  ActionItem? create(BuildContext context, WidgetRef ref) {
    if (!ref.watch(_stateProvider(source).select((ids) => ids != null))) {
      return null;
    }
    return .new(
      icon: Icons.delete_forever_outlined,
      label: context.t.delete_permanently,
      onAction: () async {
        final ids = ref.read(_stateProvider(source));
        if (ids == null) {
          return;
        }
        final clearSelection = ref.read(clearSelectionProvider(source));
        if (await deleteFromDeviceTrash(context, ref, ids) > 0) {
          clearSelection();
        }
      },
    );
  }
}

/// Restores [ids] from the device's trash, telling the progress: the system may ask to allow each batch (it offers
/// to let Immich manage media first, when that would be more than once). Returns how many were restored
Future<int> restoreFromDeviceTrash(BuildContext context, WidgetRef ref, List<String> ids) async {
  // (read now: the action's widget goes with the assets it restores)
  final t = context.t;
  final removal = DeviceRemoval.of(context, ref);
  final notifier = ref.read(deviceTrashProvider.notifier);
  final toastService = ref.read(toastServiceProvider);
  try {
    final restored = await removal.run(
      count: ids.length,
      change: DeviceChange.restore,
      remove: (batchSize, onProgress) => notifier.restore(ids, batchSize: batchSize, onProgress: onProgress),
    );
    if (restored > 0) {
      toastService.success(t.device_trash_restored(count: restored));
    }
    return restored;
  } catch (error, stack) {
    handleError(error, stack: stack, description: "Failed to restore from the device's trash");
    return 0;
  }
}

/// Deletes [ids] from the device's trash for good, as [restoreFromDeviceTrash] restores them: asked once by Immich
/// when the system does not ask (Immich manages media), with [confirmation] (else as of the selected assets)
Future<int> deleteFromDeviceTrash(BuildContext context, WidgetRef ref, List<String> ids, {String? confirmation}) async {
  final t = context.t;
  final removal = DeviceRemoval.of(context, ref);
  final notifier = ref.read(deviceTrashProvider.notifier);
  final toastService = ref.read(toastServiceProvider);
  try {
    final deleted = await removal.run(
      count: ids.length,
      confirm: (context, plan) async {
        if (plan.systemConfirms) {
          return true;
        }
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (_) => ConfirmDialog(
            title: t.delete_permanently,
            content: confirmation ?? t.device_trash_delete_confirmation(count: ids.length),
            ok: t.delete_permanently,
          ),
        );
        return confirmed == true;
      },
      remove: (batchSize, onProgress) => notifier.delete(ids, batchSize: batchSize, onProgress: onProgress),
    );
    if (deleted > 0) {
      toastService.success(t.device_trash_deleted(count: deleted));
    }
    return deleted;
  } catch (error, stack) {
    handleError(error, stack: stack, description: "Failed to delete from the device's trash");
    return 0;
  }
}
