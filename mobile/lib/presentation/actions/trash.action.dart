import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/constants/enums.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.dart';
import 'package:immich_mobile/presentation/widgets/device_removal.dart';
import 'package:immich_mobile/providers/infrastructure/asset.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/infrastructure/toast.provider.dart';
import 'package:immich_mobile/providers/trash.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:immich_mobile/utils/error_handler.dart';
import 'package:immich_mobile/widgets/common/confirm_dialog.dart';

/// An item of the trash as one ([mergeTrash]): its copy in the server's trash ([remoteId]), in the device's
/// ([deviceId]), or both
typedef TrashItem = ({String? remoteId, String? deviceId});

/// The items of the trash among [assets]: the user's in the server's trash, and their copies in the device's trash
/// ([deviceTrash], by checksum: the viewer reloads what it shows from the database, which knows nothing of the
/// device's trash), or those only there (by id); a local copy still on the device is left alone
List<TrashItem> trashItems(
  Iterable<BaseAsset> assets, {
  required String userId,
  required List<DeviceTrashEntry> deviceTrash,
}) {
  final deviceIds = {for (final entry in deviceTrash) entry.asset.id};
  final deviceIdByChecksum = {for (final entry in deviceTrash) ?entry.asset.checksum: entry.asset.id};
  final items = <TrashItem>[];
  for (final asset in assets) {
    final remoteId = asset is RemoteAsset && asset.isTrashed && asset.ownerId == userId ? asset.id : null;
    final localId = asset.localId;
    final deviceId = localId != null && deviceIds.contains(localId)
        ? localId
        : remoteId != null
        ? deviceIdByChecksum[asset.checksum]
        : null;
    if (remoteId != null || deviceId != null) {
      items.add((remoteId: remoteId, deviceId: deviceId));
    }
  }
  return items;
}

final _selectionProvider = Provider.family.autoDispose<List<TrashItem>?, ActionSource>((ref, source) {
  if (ref.watch(timelineServiceProvider.select((service) => service.origin)) != TimelineOrigin.trash) {
    return null;
  }
  final deviceTrash = ref.watch(deviceTrashProvider).valueOrNull ?? const <DeviceTrashEntry>[];
  final items = trashItems(
    ref.watch(assetsActionProvider(source)),
    userId: ref.watch(authUserProvider).id,
    deviceTrash: deviceTrash,
  );
  return items.isEmpty ? null : items;
}, dependencies: [assetsActionProvider, timelineServiceProvider]);

/// Restores the selected (or viewed) items of the trash, on the server and the device alike
class RestoreTrashAction extends AssetActionBuilder {
  const RestoreTrashAction({required super.source});

  @override
  ActionItem? create(BuildContext context, WidgetRef ref) {
    if (!ref.watch(_selectionProvider(source).select((items) => items != null))) {
      return null;
    }
    return .new(
      icon: Icons.history_rounded,
      label: context.t.restore,
      onAction: () async {
        final items = ref.read(_selectionProvider(source));
        if (items == null) {
          return;
        }
        final clearSelection = ref.read(clearSelectionProvider(source));
        if (await restoreFromTrash(context, ref, items) > 0) {
          clearSelection();
        }
      },
    );
  }
}

/// Deletes the selected (or viewed) items of the trash for good, on the server and the device alike
class DeleteTrashAction extends AssetActionBuilder {
  const DeleteTrashAction({required super.source});

  @override
  ActionItem? create(BuildContext context, WidgetRef ref) {
    if (!ref.watch(_selectionProvider(source).select((items) => items != null))) {
      return null;
    }
    return .new(
      icon: Icons.delete_forever_outlined,
      label: context.t.delete_permanently,
      onAction: () async {
        final items = ref.read(_selectionProvider(source));
        if (items == null) {
          return;
        }
        final clearSelection = ref.read(clearSelectionProvider(source));
        if (await deleteFromTrash(context, ref, items) > 0) {
          clearSelection();
        }
      },
    );
  }
}

/// Restores [items]: first their copies in the device's trash (the system may ask to allow each batch; it offers to
/// let Immich manage media first, when that would be more than once), then on the server those whose device's copy
/// was restored or that had none (the user may not allow a batch: those stay in the trash, both copies). Returns how
/// many items were restored
Future<int> restoreFromTrash(BuildContext context, WidgetRef ref, List<TrashItem> items) {
  return _change(context, ref, items, restore: true);
}

/// Deletes [items] for good, as [restoreFromTrash] restores them: asked once by Immich (the server's copies cannot be
/// brought back), with [confirmation] (else as of the selected items), unless they are only on the device and the
/// system asks
Future<int> deleteFromTrash(BuildContext context, WidgetRef ref, List<TrashItem> items, {String? confirmation}) {
  return _change(context, ref, items, restore: false, confirmation: confirmation);
}

Future<int> _change(
  BuildContext context,
  WidgetRef ref,
  List<TrashItem> items, {
  required bool restore,
  String? confirmation,
}) async {
  // (read now: the action's widget goes with the items it changes)
  final t = context.t;
  final removal = DeviceRemoval.of(context, ref);
  final notifier = ref.read(deviceTrashProvider.notifier);
  final assetService = ref.read(assetServiceProvider);
  final toastService = ref.read(toastServiceProvider);

  final deviceIds = [for (final item in items) ?item.deviceId];
  final hasRemote = items.any((item) => item.remoteId != null);

  Future<bool> confirm(BuildContext context) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => ConfirmDialog(
        title: t.delete_permanently,
        content: confirmation ?? t.trash_delete_confirmation(count: items.length),
        ok: t.delete_permanently,
      ),
    );
    return confirmed == true;
  }

  try {
    var changedOnDevice = <String>{};
    if (deviceIds.isNotEmpty) {
      await removal.run(
        count: deviceIds.length,
        change: restore ? DeviceChange.restore : DeviceChange.remove,
        confirm: restore ? null : (context, plan) async => !hasRemote && plan.systemConfirms || await confirm(context),
        remove: (batchSize, onProgress) async {
          final changed = restore
              ? await notifier.restore(deviceIds, batchSize: batchSize, onProgress: onProgress)
              : await notifier.delete(deviceIds, batchSize: batchSize, onProgress: onProgress);
          changedOnDevice = changed.toSet();
          return changed.length;
        },
      );
      if (changedOnDevice.isEmpty) {
        return 0;
      }
    } else if (!restore && !(context.mounted && await confirm(context))) {
      return 0;
    }

    final changed = [
      for (final item in items)
        if (item.deviceId == null || changedOnDevice.contains(item.deviceId)) item,
    ];
    final remoteIds = [for (final item in changed) ?item.remoteId];
    if (remoteIds.isNotEmpty) {
      await (restore ? assetService.restoreTrash(remoteIds) : assetService.delete(remoteIds));
    }
    toastService.success(
      restore
          ? t.assets_restored_count(count: changed.length)
          : t.assets_permanently_deleted_count(count: changed.length),
    );
    return changed.length;
  } catch (error, stack) {
    handleError(
      error,
      stack: stack,
      description: restore ? 'Failed to restore from trash' : 'Failed to delete from trash',
    );
    return 0;
  }
}
