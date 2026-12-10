import 'dart:async';

import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.widget.dart';
import 'package:immich_mobile/presentation/actions/asset_debug.action.dart';
import 'package:immich_mobile/presentation/actions/trash.action.dart';
import 'package:immich_mobile/presentation/widgets/action_buttons/base_action_button.widget.dart';
import 'package:immich_mobile/presentation/widgets/bottom_sheet/trash_bottom_sheet.widget.dart';
import 'package:immich_mobile/presentation/widgets/timeline/timeline.widget.dart';
import 'package:immich_mobile/providers/infrastructure/action.provider.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/providers/infrastructure/search.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/server_info.provider.dart';
import 'package:immich_mobile/providers/trash.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:immich_mobile/utils/bytes_units.dart';
import 'package:immich_mobile/widgets/common/confirm_dialog.dart';
import 'package:immich_mobile/widgets/common/immich_toast.dart';

/// The trash. Where the device has a trash Immich can show (Android 11 and later), the server's and the device's as
/// one ([mergeTrash]), as of Google Photos and Apple Photos; elsewhere the server's
@RoutePage()
class TrashPage extends ConsumerWidget {
  const TrashPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final hasDeviceTrash = ref.watch(deviceTrashSupportedProvider).valueOrNull ?? false;
    return hasDeviceTrash ? const _MergedTrash() : const _ServerTrash();
  }
}

SliverAppBar _trashAppBar(BuildContext context, {required Widget menu}) {
  return SliverAppBar(
    title: Text(context.t.trash),
    floating: true,
    snap: true,
    pinned: true,
    centerTitle: true,
    elevation: 0,
    actions: [menu],
  );
}

class _ServerTrash extends StatelessWidget {
  const _ServerTrash();

  @override
  Widget build(BuildContext context) {
    return ProviderScope(
      overrides: [
        timelineServiceProvider.overrideWith((ref) {
          final user = ref.watch(currentUserProvider);
          if (user == null) {
            throw Exception('User must be logged in to access trash');
          }

          final timelineService = ref.watch(timelineFactoryProvider).trash(user.id);
          ref.onDispose(timelineService.dispose);
          return timelineService;
        }),
      ],
      child: Timeline(
        appBar: _trashAppBar(context, menu: const _TrashKebabMenu()),
        topSliverWidgetHeight: 24,
        topSliverWidget: Consumer(
          builder: (context, ref, child) {
            final trashDays = ref.watch(serverInfoProvider.select((v) => v.serverConfig.trashDays));

            return SliverPadding(
              padding: const EdgeInsets.all(16.0),
              sliver: SliverToBoxAdapter(child: Text(context.t.trash_page_info(days: trashDays))),
            );
          },
        ),
        bottomSheet: const TrashBottomBar(),
      ),
    );
  }
}

final _trashTimelineProvider = Provider<TrashTimeline>(
  (ref) => throw UnimplementedError('Overridden by the trash page'),
  dependencies: const [],
);

/// The server's trash and the device's as one. The device's is read again as the app comes back (other apps change
/// it too)
class _MergedTrash extends ConsumerStatefulWidget {
  const _MergedTrash();

  @override
  ConsumerState<_MergedTrash> createState() => _MergedTrashState();
}

class _MergedTrashState extends ConsumerState<_MergedTrash> {
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(onResume: () => unawaited(ref.read(deviceTrashProvider.notifier).refresh()));
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final device = ref.watch(deviceTrashProvider);
    // (the device's trash read first: the server's alone would show its items twice a moment)
    final entries = device.valueOrNull ?? (device.hasError ? const <DeviceTrashEntry>[] : null);
    if (entries == null) {
      return Scaffold(
        body: CustomScrollView(
          slivers: [
            _trashAppBar(context, menu: const SizedBox.shrink()),
            const SliverFillRemaining(hasScrollBody: false, child: Center(child: CircularProgressIndicator())),
          ],
        ),
      );
    }

    return ProviderScope(
      overrides: [
        _trashTimelineProvider.overrideWith((ref) {
          final user = ref.watch(currentUserProvider);
          if (user == null) {
            throw Exception('User must be logged in to access trash');
          }
          final groupBy = ref.read(timelineFactoryProvider).groupBy;
          final timeline = TrashTimeline(
            ref.watch(driftProvider).timelineRepository.trash(user.id, groupBy),
            groupBy,
            ref.read(deviceTrashProvider).valueOrNull ?? const [],
          );
          ref.listen(deviceTrashProvider, (_, next) {
            if (next.valueOrNull case final entries?) {
              timeline.updateDevice(entries);
            }
          });
          ref.onDispose(timeline.dispose);
          return timeline;
        }),
        timelineServiceProvider.overrideWith((ref) => ref.watch(_trashTimelineProvider).service),
      ],
      child: Timeline(
        appBar: _trashAppBar(context, menu: const _MergedTrashKebabMenu()),
        topSliverWidgetHeight: 24,
        topSliverWidget: SliverPadding(
          padding: const EdgeInsets.all(16.0),
          sliver: SliverToBoxAdapter(child: _MergedTrashInfo(entries: entries)),
        ),
        bottomSheet: const _MergedTrashBottomBar(),
      ),
    );
  }
}

/// How long the server keeps what is in its trash, and what of it the device's trash still keeps
class _MergedTrashInfo extends ConsumerWidget {
  const _MergedTrashInfo({required this.entries});

  final List<DeviceTrashEntry> entries;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final trashDays = ref.watch(serverInfoProvider.select((v) => v.serverConfig.trashDays));
    final lines = [context.t.trash_page_info(days: trashDays)];
    if (entries.isNotEmpty) {
      final now = DateTime.now();
      final firstExpiry = entries.map((entry) => entry.expiresAt).reduce((a, b) => a.isBefore(b) ? a : b);
      final days = (firstExpiry.difference(now).inHours / 24).ceil().clamp(0, 9999);
      final size = entries.fold(0, (sum, entry) => sum + entry.size);
      lines.add(context.t.device_trash_info(count: entries.length, space: formatBytes(size), days: days));
    }
    return Text(lines.join('\n'));
  }
}

class _MergedTrashBottomBar extends StatelessWidget {
  const _MergedTrashBottomBar();

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.bottomCenter,
      child: Container(
        color: context.themeData.canvasColor,
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: const SafeArea(
          top: false,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: <ActionColumnButton>[
              .new(action: AssetDebugAction(source: .timeline)),
              .new(action: DeleteTrashAction(source: .timeline)),
              .new(action: RestoreTrashAction(source: .timeline)),
            ],
          ),
        ),
      ),
    );
  }
}

/// Empties the trash as one, or restores all of it
class _MergedTrashKebabMenu extends ConsumerWidget {
  const _MergedTrashKebabMenu();

  List<TrashItem> _all(WidgetRef ref) => trashItems(
    ref.read(_trashTimelineProvider).assets,
    userId: ref.read(authUserProvider).id,
    deviceTrash: ref.read(deviceTrashProvider).valueOrNull ?? const <DeviceTrashEntry>[],
  );

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return MenuAnchor(
      consumeOutsideTap: true,
      style: _menuStyle(context),
      menuChildren: [
        BaseActionButton(
          label: context.t.empty_trash,
          iconData: Icons.delete_forever_outlined,
          onPressed: () => deleteFromTrash(context, ref, _all(ref), all: true).ignore(),
          menuItem: true,
        ),
        BaseActionButton(
          label: context.t.restore_all,
          iconData: Icons.restore_outlined,
          onPressed: () => restoreFromTrash(context, ref, _all(ref), all: true).ignore(),
          menuItem: true,
        ),
      ],
      builder: (context, controller, child) {
        return IconButton(
          icon: const Icon(Icons.more_vert_rounded),
          onPressed: () => controller.isOpen ? controller.close() : controller.open(),
        );
      },
    );
  }
}

MenuStyle _menuStyle(BuildContext context) => MenuStyle(
  backgroundColor: WidgetStatePropertyAll(context.themeData.scaffoldBackgroundColor),
  surfaceTintColor: const WidgetStatePropertyAll(Colors.grey),
  elevation: const WidgetStatePropertyAll(4),
  shape: const WidgetStatePropertyAll(RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(12)))),
  padding: const WidgetStatePropertyAll(EdgeInsets.symmetric(vertical: 6)),
);

class _TrashKebabMenu extends ConsumerWidget {
  const _TrashKebabMenu();

  /// Asks, then runs [action] on the whole trash; [offlineNote] tells of its offline assets, which the server leaves in
  /// it (only when there are some)
  Future<void> _confirmAndRun(
    BuildContext context,
    WidgetRef ref, {
    required String title,
    required String content,
    required String Function(int count) offlineNote,
    required Future<ActionResult> Function(String userId, {Set<String> offline}) action,
    required String Function(int count) successMsg,
  }) async {
    final user = ref.read(currentUserProvider);
    if (user == null) {
      return;
    }
    final offline = await offlineInServerTrash(ref.read(searchApiRepositoryProvider), user.id);
    if (!context.mounted) {
      return;
    }
    await showDialog<bool>(
      context: context,
      builder: (_) => ConfirmDialog(
        title: title,
        content: offline.isEmpty ? content : '$content\n\n${offlineNote(offline.length)}',
        onOk: () async {
          final result = await action(user.id, offline: offline);
          if (!context.mounted) {
            return;
          }
          ImmichToast.show(
            context: context,
            msg: result.success ? successMsg(result.count) : context.t.scaffold_body_error_occurred,
            toastType: result.success ? ToastType.success : ToastType.error,
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return MenuAnchor(
      consumeOutsideTap: true,
      style: _menuStyle(context),
      menuChildren: [
        BaseActionButton(
          label: context.t.empty_trash,
          iconData: Icons.delete_forever_outlined,
          onPressed: () => _confirmAndRun(
            context,
            ref,
            title: context.t.empty_trash,
            content: context.t.empty_trash_confirmation,
            offlineNote: (count) => context.t.trash_offline_empty_note(count: count),
            action: ref.read(actionProvider.notifier).emptyTrash,
            successMsg: (count) => context.t.assets_permanently_deleted_count(count: count),
          ),
          menuItem: true,
        ),
        BaseActionButton(
          label: context.t.restore_all,
          iconData: Icons.restore_outlined,
          onPressed: () => _confirmAndRun(
            context,
            ref,
            title: context.t.restore_all,
            content: context.t.trash_restore_all_confirmation,
            offlineNote: (count) => context.t.trash_offline_restore_note(count: count),
            action: ref.read(actionProvider.notifier).restoreAllTrash,
            successMsg: (count) => context.t.assets_restored_count(count: count),
          ),
          menuItem: true,
        ),
      ],
      builder: (context, controller, child) {
        return IconButton(
          icon: const Icon(Icons.more_vert_rounded),
          onPressed: () => controller.isOpen ? controller.close() : controller.open(),
        );
      },
    );
  }
}
