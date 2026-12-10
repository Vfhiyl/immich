import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/constants/enums.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.dart';
import 'package:immich_mobile/presentation/widgets/device_removal.dart';
import 'package:immich_mobile/providers/infrastructure/asset.provider.dart';
import 'package:immich_mobile/providers/infrastructure/search.provider.dart';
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
  final index = DeviceTrashIndex(deviceTrash);
  final items = <TrashItem>[];
  for (final asset in assets) {
    final remoteId = asset is RemoteAsset && asset.isTrashed && asset.ownerId == userId ? asset.id : null;
    final deviceId = index.copyOf(asset, byChecksum: remoteId != null)?.asset.id;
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
/// was restored or that had none (the user may not allow a batch: those stay in the trash, both copies). [all]: the
/// whole trash, asked first. Offline assets (of an external library, their files gone) are left in the trash, as the
/// server leaves them: told only when there are some (asking first then also for selected items). Returns how many
/// items were restored
Future<int> restoreFromTrash(BuildContext context, WidgetRef ref, List<TrashItem> items, {bool all = false}) {
  return _change(context, ref, items, restore: true, all: all);
}

/// Deletes [items] for good, as [restoreFromTrash] restores them: asked once by Immich (the server's copies cannot be
/// brought back), unless they are only on the device and the system asks. [all]: emptying the trash, which leaves
/// offline assets in it, as the server does (told only when there are some)
Future<int> deleteFromTrash(BuildContext context, WidgetRef ref, List<TrashItem> items, {bool all = false}) {
  return _change(context, ref, items, restore: false, all: all);
}

Future<int> _change(
  BuildContext context,
  WidgetRef ref,
  List<TrashItem> selected, {
  required bool restore,
  required bool all,
}) async {
  // (read now: the action's widget goes with the items it changes)
  final t = context.t;
  final removal = DeviceRemoval.of(context, ref);
  final notifier = ref.read(deviceTrashProvider.notifier);
  final assetService = ref.read(assetServiceProvider);
  final toastService = ref.read(toastServiceProvider);
  final searchApi = ref.read(searchApiRepositoryProvider);
  final userId = ref.read(authUserProvider).id;

  try {
    // the server restores no offline asset (nor empties them from the trash): their server's part is left alone
    final offline = restore || all ? await offlineInServerTrash(searchApi, userId) : const <String>{};
    final offlineCount = selected.where((item) => offline.contains(item.remoteId)).length;
    final items = offlineCount == 0
        ? selected
        : [
            for (final item in selected)
              if (!offline.contains(item.remoteId))
                item
              else if (item.deviceId != null)
                (remoteId: null, deviceId: item.deviceId),
          ];
    if (items.isEmpty) {
      // nothing else to do: why, in full
      if (offlineCount > 0 && context.mounted) {
        await showDialog<void>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text(restore ? (all ? t.restore_all : t.restore) : t.empty_trash),
            content: Text(
              restore
                  ? t.trash_offline_only_restore_note(count: offlineCount)
                  : t.trash_offline_only_empty_note(count: offlineCount),
            ),
            actions: [TextButton(onPressed: () => Navigator.of(context).pop(), child: Text(t.ok))],
          ),
        );
      }
      return 0;
    }
    final offlineNote = offlineCount == 0
        ? null
        : restore
        ? t.trash_offline_restore_note(count: offlineCount)
        : t.trash_offline_empty_note(count: offlineCount);

    final deviceIds = [for (final item in items) ?item.deviceId];
    final hasRemote = items.any((item) => item.remoteId != null);

    Future<bool> confirm(BuildContext context) async {
      final String title;
      final String content;
      if (restore && !all) {
        // (asked only for offline ones among them: why first, then about the others)
        title = t.restore;
        content =
            '${t.trash_offline_selected_restore_note(count: offlineCount)}\n\n'
            '${t.trash_restore_others_confirmation(count: items.length)}';
      } else if (restore) {
        (title, content) = (t.restore_all, t.trash_restore_all_confirmation);
      } else if (all) {
        (title, content) = (t.empty_trash, t.empty_trash_confirmation);
      } else {
        (title, content) = (t.delete_permanently, t.trash_delete_confirmation(count: items.length));
      }
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (_) => ConfirmDialog(
          title: title,
          content: offlineNote == null || (restore && !all) ? content : '$content\n\n$offlineNote',
          ok: restore ? t.restore : t.delete_permanently,
        ),
      );
      return confirmed == true;
    }

    // restoring the whole trash is asked first; restoring selected items, only when some of them are offline (to tell)
    if (restore && (all || offlineNote != null) && !(context.mounted && await confirm(context))) {
      return 0;
    }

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
    final done = restore
        ? t.assets_restored_count(count: changed.length)
        : t.assets_permanently_deleted_count(count: changed.length);
    toastService.success(done);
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
