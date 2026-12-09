import 'dart:async';

import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.widget.dart';
import 'package:immich_mobile/presentation/actions/device_trash.action.dart';
import 'package:immich_mobile/presentation/widgets/action_buttons/base_action_button.widget.dart';
import 'package:immich_mobile/presentation/widgets/bottom_sheet/trash_bottom_sheet.widget.dart';
import 'package:immich_mobile/presentation/widgets/timeline/timeline.widget.dart';
import 'package:immich_mobile/providers/device_trash.provider.dart';
import 'package:immich_mobile/providers/infrastructure/action.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/server_info.provider.dart';
import 'package:immich_mobile/providers/user.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:immich_mobile/utils/bytes_units.dart';
import 'package:immich_mobile/widgets/common/confirm_dialog.dart';
import 'package:immich_mobile/widgets/common/immich_toast.dart';

/// The trash: the server's, and where the device has a trash Immich can show (Android 11 and later), the device's in
/// a tab of its own: they keep their items apart, for different times, and empty different places (the server's
/// storage, the device's)
@RoutePage()
class TrashPage extends ConsumerWidget {
  const TrashPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final hasDeviceTrash = ref.watch(deviceTrashSupportedProvider).valueOrNull ?? false;
    if (!hasDeviceTrash) {
      return const _ServerTrash();
    }
    // (tabs switched by tapping them only: swiping selects photos)
    return const DefaultTabController(
      length: 2,
      child: TabBarView(
        physics: NeverScrollableScrollPhysics(),
        children: [_ServerTrash(withTabs: true), _DeviceTrash()],
      ),
    );
  }
}

class _TrashTabs extends StatelessWidget implements PreferredSizeWidget {
  const _TrashTabs();

  @override
  Size get preferredSize => const Size.fromHeight(kTextTabBarHeight);

  @override
  Widget build(BuildContext context) {
    return TabBar(
      tabs: [
        Tab(text: context.t.trash_tab_server),
        Tab(text: context.t.trash_tab_device),
      ],
    );
  }
}

SliverAppBar _trashAppBar(BuildContext context, {required bool withTabs, required Widget menu}) {
  return SliverAppBar(
    title: Text(context.t.trash),
    floating: true,
    snap: true,
    pinned: true,
    centerTitle: true,
    elevation: 0,
    actions: [menu],
    bottom: withTabs ? const _TrashTabs() : null,
  );
}

class _ServerTrash extends StatelessWidget {
  const _ServerTrash({this.withTabs = false});

  final bool withTabs;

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
        appBar: _trashAppBar(context, withTabs: withTabs, menu: const _TrashKebabMenu()),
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

/// The device's trash: what any app trashed on the device, until the system deletes it for good. Read again as the
/// app comes back (other apps change it too)
class _DeviceTrash extends ConsumerStatefulWidget {
  const _DeviceTrash();

  @override
  ConsumerState<_DeviceTrash> createState() => _DeviceTrashState();
}

class _DeviceTrashState extends ConsumerState<_DeviceTrash> {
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
    final trash = ref.watch(deviceTrashProvider);
    final entries = trash.valueOrNull;
    if (entries == null || entries.isEmpty) {
      return Scaffold(
        body: CustomScrollView(
          slivers: [
            _trashAppBar(context, withTabs: true, menu: const SizedBox.shrink()),
            SliverFillRemaining(
              hasScrollBody: false,
              child: Center(
                child: trash.hasError
                    ? Text(context.t.scaffold_body_error_occurred)
                    : entries == null
                    ? const CircularProgressIndicator()
                    : Text(context.t.device_trash_empty, style: context.textTheme.bodyLarge),
              ),
            ),
          ],
        ),
      );
    }

    return ProviderScope(
      overrides: [
        timelineServiceProvider.overrideWith((ref) {
          final timeline = DeviceTrashTimeline(ref.read(timelineFactoryProvider).groupBy);
          ref.listen(deviceTrashProvider, (_, next) {
            final entries = next.valueOrNull;
            if (entries != null) {
              timeline.update(entries);
            }
          }, fireImmediately: true);
          ref.onDispose(timeline.dispose);
          return timeline.service;
        }),
      ],
      child: Timeline(
        appBar: _trashAppBar(context, withTabs: true, menu: const _DeviceTrashKebabMenu()),
        topSliverWidgetHeight: 24,
        topSliverWidget: SliverPadding(
          padding: const EdgeInsets.all(16.0),
          sliver: SliverToBoxAdapter(child: Text(_info(context, entries))),
        ),
        bottomSheet: const _DeviceTrashBottomBar(),
      ),
    );
  }

  String _info(BuildContext context, List<DeviceTrashEntry> entries) {
    final now = DateTime.now();
    final firstExpiry = entries.map((entry) => entry.expiresAt).reduce((a, b) => a.isBefore(b) ? a : b);
    final days = (firstExpiry.difference(now).inHours / 24).ceil().clamp(0, 9999);
    final size = entries.fold(0, (sum, entry) => sum + entry.size);
    return context.t.device_trash_info(count: entries.length, space: formatBytes(size), days: days);
  }
}

class _DeviceTrashBottomBar extends StatelessWidget {
  const _DeviceTrashBottomBar();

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
              .new(action: DeleteDeviceTrashAction(source: .timeline)),
              .new(action: RestoreDeviceTrashAction(source: .timeline)),
            ],
          ),
        ),
      ),
    );
  }
}

/// Restores everything in the device's trash, or empties it
class _DeviceTrashKebabMenu extends ConsumerWidget {
  const _DeviceTrashKebabMenu();

  List<String> _ids(WidgetRef ref) => [
    for (final entry in ref.read(deviceTrashProvider).valueOrNull ?? const <DeviceTrashEntry>[]) entry.asset.id,
  ];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return MenuAnchor(
      consumeOutsideTap: true,
      style: _menuStyle(context),
      menuChildren: [
        BaseActionButton(
          label: context.t.empty_trash,
          iconData: Icons.delete_forever_outlined,
          onPressed: () {
            final ids = _ids(ref);
            deleteFromDeviceTrash(
              context,
              ref,
              ids,
              confirmation: context.t.device_trash_empty_confirmation(count: ids.length),
            ).ignore();
          },
          menuItem: true,
        ),
        BaseActionButton(
          label: context.t.restore_all,
          iconData: Icons.restore_outlined,
          onPressed: () => restoreFromDeviceTrash(context, ref, _ids(ref)).ignore(),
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

  Future<void> _confirmAndRun(
    BuildContext context,
    WidgetRef ref, {
    required String title,
    required String content,
    required Future<ActionResult> Function(String userId) action,
    required String Function(int count) successMsg,
  }) async {
    await showDialog<bool>(
      context: context,
      builder: (_) => ConfirmDialog(
        title: title,
        content: content,
        onOk: () async {
          final user = ref.read(currentUserProvider);
          if (user == null) {
            return;
          }
          final result = await action(user.id);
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
            content: context.t.assets_restore_confirmation,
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
