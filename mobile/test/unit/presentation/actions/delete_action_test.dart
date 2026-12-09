import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.widget.dart';
import 'package:immich_mobile/presentation/actions/delete.action.dart';
import 'package:immich_mobile/providers/server_info.provider.dart';
import 'package:immich_mobile/widgets/common/confirm_dialog.dart';
import 'package:immich_ui/immich_ui.dart';
import 'package:mocktail/mocktail.dart';

import '../../../service.mocks.dart';
import '../../factories/local_asset_factory.dart';
import '../../factories/remote_asset_factory.dart';
import '../presentation_context.dart';

void main() {
  late PresentationContext context;
  late MockAssetService assetService;
  late MockCleanupService cleanupService;

  setUp(() async {
    context = await PresentationContext.create();
    assetService = context.service.asset.service;
    cleanupService = context.service.cleanup.service;
  });

  tearDown(() async {
    debugDefaultTargetPlatformOverride = null;
    await context.dispose();
  });

  /// The device copies [ids] removed, however (to the trash or not, in whichever batches)
  Future<int> deleteLocal(List<String> ids) => cleanupService.deleteLocalAssets(
    ids,
    permanently: any(named: 'permanently'),
    batchSize: any(named: 'batchSize'),
    onProgress: any(named: 'onProgress'),
  );

  RemoteAsset owned({AssetVisibility visibility = .timeline, DateTime? deletedAt, String? localId}) =>
      RemoteAssetFactory.create(
        ownerId: context.currentUser.id,
        visibility: visibility,
        deletedAt: deletedAt,
        localId: localId,
      );

  Future<void> pumpDelete(WidgetTester tester, Set<BaseAsset> selection, {bool trashEnabled = true}) async {
    if (!trashEnabled) {
      when(
        () => context.service.serverInfo.getServerFeatures(),
      ).thenAnswer((_) async => const .new(trash: false, map: true, oauthEnabled: false, passwordLogin: true));
    }

    await tester.pumpTestWidget(
      context,
      const ActionIconButton(action: DeleteAction(source: .timeline)),
      overrides: context.selected(selection),
    );

    if (!trashEnabled) {
      final scope = ProviderScope.containerOf(tester.element(find.byType(ActionIconButton)), listen: false);
      await scope.read(serverInfoProvider.notifier).getServerFeatures();
      await tester.pumpAndSettle();
    }

    await tester.tap(find.byType(ImmichIconButton));
    await tester.pump();
  }

  Future<void> respondToDialog(WidgetTester tester, {required bool confirm}) async {
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byType(ConfirmDialog), findsOneWidget);
    await tester.tap(find.byType(TextButton).at(confirm ? 1 : 0)); // [cancel, ok]
    await tester.pumpAndSettle();
  }

  group('DeleteAction', () {
    group('trash', () {
      testWidgets('trashes a remote-only owned asset', (tester) async {
        final asset = owned();

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();

        verify(() => assetService.trash([asset.id])).called(1);
        verifyNever(() => assetService.delete(any()));
        verifyNever(() => deleteLocal(any()));
      });

      testWidgets('ignores assets owned by someone else', (tester) async {
        final mine = owned();
        final theirs = RemoteAssetFactory.create();

        await pumpDelete(tester, {mine, theirs});
        await tester.pumpAndSettle();

        verify(() => assetService.trash([mine.id])).called(1);
      });

      testWidgets('trashes a merged asset and removes its device copy', (tester) async {
        when(() => deleteLocal(['local'])).thenAnswer((_) async => 1);
        final asset = owned(localId: 'local');

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();

        verify(() => deleteLocal(['local'])).called(1);
        verify(() => assetService.trash([asset.id])).called(1);
      });

      testWidgets('does not trash a merged asset when the MANAGE_MEDIA prompt is cancelled', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.hasManageMediaPermission).thenAnswer((_) async => true);
        final asset = owned(localId: 'local');

        await pumpDelete(tester, {asset});
        await respondToDialog(tester, confirm: false);

        verifyNever(() => deleteLocal(any()));
        verifyNever(() => assetService.trash(any()));
        verifyNever(() => assetService.delete(any()));
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('does not trash a merged asset when the Android system prompt is cancelled', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 30);
        when(() => deleteLocal(['local'])).thenAnswer((_) async => 0);
        final asset = owned(localId: 'local');

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();

        verify(() => deleteLocal(['local'])).called(1);
        verifyNever(() => assetService.trash(any()));
        verifyNever(() => assetService.delete(any()));
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('finishes trashing when the action context is disposed during local cleanup', (tester) async {
        final asset = owned(localId: 'local');
        final cleanupResult = Completer<int>();
        when(() => deleteLocal(['local'])).thenAnswer((_) => cleanupResult.future);
        var showAction = true;
        late StateSetter updateHost;

        await tester.pumpTestWidget(
          context,
          StatefulBuilder(
            builder: (_, setState) {
              updateHost = setState;
              return showAction
                  ? const ActionIconButton(action: DeleteAction(source: .timeline))
                  : const SizedBox.shrink();
            },
          ),
          overrides: context.selected({asset}),
        );

        await tester.tap(find.byType(ImmichIconButton));
        await tester.pump();
        updateHost(() => showAction = false);
        await tester.pump();
        cleanupResult.complete(1);
        await tester.pumpAndSettle();

        verify(() => assetService.trash([asset.id])).called(1);
      });

      testWidgets('offers an undo that restores the trashed assets', (tester) async {
        final asset = owned();

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();
        await tester.tap(find.text('Undo'));
        await tester.pump();

        verify(() => assetService.restoreTrash([asset.id])).called(1);
      });
    });

    group('permanent', () {
      testWidgets('permanently deletes when the trash feature is disabled', (tester) async {
        final asset = owned();

        await pumpDelete(tester, {asset}, trashEnabled: false);
        await respondToDialog(tester, confirm: true);

        verify(() => assetService.delete([asset.id])).called(1);
        verifyNever(() => assetService.trash(any()));
      });

      testWidgets('offers no undo for a permanent delete', (tester) async {
        await pumpDelete(tester, {owned()}, trashEnabled: false);
        await respondToDialog(tester, confirm: true);
        await tester.pumpAndSettle();

        expect(find.byType(SnackBar), findsOneWidget);
        expect(find.text('Undo'), findsNothing);
      });

      testWidgets('permanently deletes a merged asset and removes its device copy', (tester) async {
        final asset = owned(localId: 'local');

        await pumpDelete(tester, {asset}, trashEnabled: false);
        await respondToDialog(tester, confirm: true);

        verify(() => assetService.delete([asset.id])).called(1);
        verify(() => deleteLocal(['local'])).called(1);
      });

      testWidgets('permanently deletes already trashed assets even with trash enabled', (tester) async {
        final asset = owned(deletedAt: DateTime(2024));

        await pumpDelete(tester, {asset});
        await respondToDialog(tester, confirm: true);

        verify(() => assetService.delete([asset.id])).called(1);
        verifyNever(() => assetService.trash(any()));
      });

      testWidgets('permanently deletes locked folder assets even with trash enabled', (tester) async {
        final asset = owned(visibility: .locked, localId: 'local');

        await pumpDelete(tester, {asset});
        await respondToDialog(tester, confirm: true);

        verify(() => assetService.delete([asset.id])).called(1);
        verify(() => deleteLocal(['local'])).called(1);
      });

      testWidgets('does nothing when the confirmation is cancelled', (tester) async {
        final asset = owned(visibility: .locked, localId: 'local');

        await pumpDelete(tester, {asset});
        await respondToDialog(tester, confirm: false);

        verifyNever(() => assetService.delete(any()));
        verifyNever(() => deleteLocal(any()));
      });
    });

    group('local only', () {
      testWidgets('removes the device copy with no remote call', (tester) async {
        final asset = LocalAssetFactory.create();

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();

        verify(() => deleteLocal([asset.id])).called(1);
        verifyNever(() => assetService.trash(any()));
        verifyNever(() => assetService.delete(any()));
      });

      testWidgets('is labelled trash', (tester) async {
        await tester.pumpTestWidget(
          context,
          const ActionButton(action: DeleteAction(source: .timeline)),
          overrides: context.selected({LocalAssetFactory.create()}),
        );

        expect(find.text(StaticTranslations.instance.trash), findsOneWidget);
        expect(find.text(StaticTranslations.instance.delete), findsNothing);
      });
    });

    group('prompt handling', () {
      testWidgets('permanent delete shows a single app dialog', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 28);
        final asset = owned(localId: 'local');

        await pumpDelete(tester, {asset}, trashEnabled: false);
        await tester.pump(const Duration(milliseconds: 300));

        expect(find.text(StaticTranslations.instance.delete_dialog_title), findsOneWidget);
        await tester.tap(find.byType(TextButton).at(1));
        await tester.pumpAndSettle();

        expect(find.byType(ConfirmDialog), findsNothing);
        verify(() => assetService.delete([asset.id])).called(1);
        verify(() => deleteLocal(['local'])).called(1);
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('local only delete on Android with MANAGE_MEDIA shows the prompt', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.hasManageMediaPermission).thenAnswer((_) async => true);
        final asset = LocalAssetFactory.create();

        await pumpDelete(tester, {asset});
        await tester.pump(const Duration(milliseconds: 300));

        expect(find.text(StaticTranslations.instance.move_to_device_trash), findsOneWidget);
        // not "backed up": it is not
        expect(find.text(StaticTranslations.instance.move_to_device_trash_non_backed_up), findsOneWidget);
        await tester.tap(find.byType(TextButton).at(1)); // confirm
        await tester.pumpAndSettle();

        verify(() => deleteLocal([asset.id])).called(1);
        // Has to be cleared inside the body; the framework asserts on it before tearDown runs.
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('local only delete on Android with MANAGE_MEDIA deletes nothing when cancelled', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.hasManageMediaPermission).thenAnswer((_) async => true);
        final asset = LocalAssetFactory.create();

        await pumpDelete(tester, {asset});
        await respondToDialog(tester, confirm: false);

        verifyNever(() => deleteLocal(any()));
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('local only delete on Android 30 shows no Flutter prompt', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 30);
        final asset = LocalAssetFactory.create();

        await pumpDelete(tester, {asset});
        await tester.pumpAndSettle();

        expect(find.byType(ConfirmDialog), findsNothing);
        verify(() => deleteLocal([asset.id])).called(1);
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('backed up device copy below API 30 shows the delete prompt, not the backup warning', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 28);
        final asset = LocalAssetFactory.create(remoteId: 'remote');

        await pumpDelete(tester, {asset});
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text(StaticTranslations.instance.delete_dialog_alert_local), findsOneWidget);
        await respondToDialog(tester, confirm: true);

        verify(() => deleteLocal([asset.id])).called(1);
        debugDefaultTargetPlatformOverride = null;
      });

      testWidgets('mixed selection below API 30 warns about the local only asset', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 28);
        final backedUp = owned(localId: 'local');
        final localOnly = LocalAssetFactory.create();
        when(() => deleteLocal(['local', localOnly.id])).thenAnswer((_) async => 1);

        await pumpDelete(tester, {backedUp, localOnly});
        await tester.pump(const Duration(milliseconds: 300));
        expect(find.text(StaticTranslations.instance.delete_dialog_alert_local_non_backed_up), findsOneWidget);
        await respondToDialog(tester, confirm: true);

        verify(() => assetService.trash([backedUp.id])).called(1);
        verify(() => deleteLocal(['local', localOnly.id])).called(1);
        debugDefaultTargetPlatformOverride = null;
      });
    });

    testWidgets('is hidden when nothing can be deleted', (tester) async {
      await tester.pumpTestWidget(
        context,
        const ActionIconButton(action: DeleteAction(source: .timeline)),
        overrides: context.selected({RemoteAssetFactory.create()}),
      );

      expect(find.byType(ImmichIconButton), findsNothing);
    });
  });

  group('CleanupLocalAction', () {
    testWidgets('deletes only backed up device copies', (tester) async {
      final backedUp = LocalAssetFactory.create(remoteId: 'remote');
      final localOnly = LocalAssetFactory.create();

      await tester.pumpTestAction(
        context,
        const CleanupLocalAction(source: .timeline),
        overrides: context.selected({backedUp, localOnly}),
      );
      await tester.pumpAndSettle();

      verify(() => deleteLocal([backedUp.id])).called(1);
    });

    testWidgets('is hidden when no backed up assets are selected', (tester) async {
      await tester.pumpTestWidget(
        context,
        const ActionIconButton(action: CleanupLocalAction(source: .timeline)),
        overrides: context.selected({LocalAssetFactory.create()}),
      );

      expect(find.byType(ImmichIconButton), findsNothing);
    });

    testWidgets('asks before deleting on Android below API 30', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 28);
      final asset = LocalAssetFactory.create(remoteId: 'remote');

      await tester.pumpTestAction(
        context,
        const CleanupLocalAction(source: .timeline),
        overrides: context.selected({asset}),
      );
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text(StaticTranslations.instance.delete_dialog_alert_local), findsOneWidget);
      await respondToDialog(tester, confirm: true);

      verify(() => deleteLocal([asset.id])).called(1);
      debugDefaultTargetPlatformOverride = null;
    });
  });

  group('removal from the device', () {
    final t = StaticTranslations.instance;

    Future<void> pumpCleanup(WidgetTester tester, List<LocalAsset> assets) => tester.pumpTestAction(
      context,
      const CleanupLocalAction(source: .timeline),
      overrides: context.selected(assets.toSet()),
    );

    List<LocalAsset> backedUp(int count) =>
        List.generate(count, (i) => LocalAssetFactory.create(id: 'local-$i', remoteId: 'remote-$i'));

    /// The batch size the device copies were removed in
    int removedInBatchesOf() =>
        verify(
              () => cleanupService.deleteLocalAssets(
                any(),
                permanently: any(named: 'permanently'),
                batchSize: captureAny(named: 'batchSize'),
                onProgress: any(named: 'onProgress'),
              ),
            ).captured.single
            as int;

    testWidgets('tells how many are removed while it removes them', (tester) async {
      final result = Completer<int>();
      void Function(int)? onProgress;
      when(() => deleteLocal(any())).thenAnswer((invocation) {
        onProgress = invocation.namedArguments[#onProgress] as void Function(int)?;
        return result.future;
      });

      await pumpCleanup(tester, backedUp(2));
      await tester.pump();
      expect(find.text(t.device_removal_title), findsOneWidget);
      expect(find.text(t.device_removal_progress(removed: 0, count: 2)), findsOneWidget);

      onProgress!(1);
      await tester.pump();
      expect(find.text(t.device_removal_progress(removed: 1, count: 2)), findsOneWidget);

      result.complete(2);
      await tester.pumpAndSettle();
      expect(find.text(t.device_removal_title), findsNothing);
    });

    testWidgets('Android 12 and later: within one batch the system asks, so the app does not', (tester) async {
      await pumpCleanup(tester, backedUp(3));
      await tester.pumpAndSettle();

      expect(find.byType(ConfirmDialog), findsNothing);
      expect(find.text(t.manage_media_offer_title), findsNothing);
      expect(removedInBatchesOf(), 2000);
    });

    testWidgets('Android 12 and later: more than one batch, going on allowing each one', (tester) async {
      await pumpCleanup(tester, backedUp(2001));
      await tester.pump();

      expect(find.text(t.manage_media_offer_title), findsOneWidget);
      await tester.tap(find.text(t.manage_media_offer_skip));
      await tester.pumpAndSettle();

      verifyNever(context.repository.permission.requestManageMediaPermission);
      expect(removedInBatchesOf(), 2000);
    });

    testWidgets('Android 12 and later: more than one batch, letting Immich manage media', (tester) async {
      when(context.repository.permission.requestManageMediaPermission).thenAnswer((_) async => true);

      await pumpCleanup(tester, backedUp(2001));
      await tester.pump();
      await tester.tap(find.text(t.manage_media_offer_grant));
      // (not settled: the action shows that it runs as long as it asks)
      await tester.pump(const Duration(milliseconds: 300));

      // the system asks no more: the app does, once
      expect(find.text(t.move_to_device_trash), findsOneWidget);
      await respondToDialog(tester, confirm: true);

      expect(removedInBatchesOf(), 2000);
    });

    testWidgets('Android 12 and later: the offer dismissed removes nothing', (tester) async {
      await pumpCleanup(tester, backedUp(2001));
      await tester.pump();
      expect(find.text(t.manage_media_offer_title), findsOneWidget);

      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();

      expect(find.text(t.manage_media_offer_title), findsNothing);
      verifyNever(() => deleteLocal(any()));
    });

    testWidgets('Android 12 and later: with media managed already, no offer, the app asks once', (tester) async {
      when(context.repository.permission.hasManageMediaPermission).thenAnswer((_) async => true);

      await pumpCleanup(tester, backedUp(2001));
      await tester.pump();
      expect(find.text(t.manage_media_offer_title), findsNothing);
      await respondToDialog(tester, confirm: true);

      // (the system shows its own progress for each request even so: as few as for when it asks)
      expect(removedInBatchesOf(), 2000);
    });

    testWidgets('Android 11: no offer, the system asks for each batch', (tester) async {
      when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 30);

      await pumpCleanup(tester, backedUp(2001));
      await tester.pumpAndSettle();

      expect(find.text(t.manage_media_offer_title), findsNothing);
      expect(find.byType(ConfirmDialog), findsNothing);
      expect(removedInBatchesOf(), 2000);
    });

    testWidgets('Android 10 and earlier: the app asks, batches to tell the progress by', (tester) async {
      when(context.repository.permission.getAndroidSdkVersion).thenAnswer((_) async => 29);

      await pumpCleanup(tester, backedUp(2001));
      await tester.pump();
      expect(find.text(t.delete_dialog_title), findsOneWidget);
      await respondToDialog(tester, confirm: true);

      expect(removedInBatchesOf(), 500);
    });

    testWidgets('iOS: the system asks, for as many as it takes at once', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;

      await pumpCleanup(tester, backedUp(2001));
      await tester.pumpAndSettle();

      expect(find.byType(ConfirmDialog), findsNothing);
      expect(removedInBatchesOf(), 10000);
      debugDefaultTargetPlatformOverride = null;
    });
  });
}
