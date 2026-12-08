import 'dart:async';
import 'dart:math' as math;

import 'package:auto_route/auto_route.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/config/app_config.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/presentation/widgets/images/thumbnail_tile.widget.dart';
import 'package:immich_mobile/presentation/widgets/timeline/timeline.widget.dart';
import 'package:immich_mobile/providers/haptic_feedback.provider.dart';
import 'package:immich_mobile/providers/infrastructure/readonly_mode.provider.dart';
import 'package:immich_mobile/providers/infrastructure/settings.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/timeline/multiselect.provider.dart';

import '../../../fixtures/asset.stub.dart';

class _NotReadOnly extends ReadOnlyModeNotifier {
  @override
  bool build() => false;
}

class _NoHaptics extends HapticNotifier {
  _NoHaptics(super.ref);

  @override
  void heavyImpact() {}

  @override
  void selectionClick() {}
}

void main() {
  late List<BaseAsset> assets;
  late ProviderContainer container;
  late RootStackRouter router;

  Future<void> pumpTimeline(WidgetTester tester) async {
    assets = List<BaseAsset>.generate(40, (i) => LocalAssetStub.image1.copyWith(id: 'a$i'));
    final service = TimelineService((
      assetSource: (i, n) async => assets.sublist(i, math.min(i + n, assets.length)),
      bucketSource: () => Stream.value([TimeBucket(date: DateTime(2025), assetCount: assets.length)]),
      origin: TimelineOrigin.main,
    ));
    addTearDown(service.dispose);

    container = ProviderContainer(
      overrides: [
        timelineServiceProvider.overrideWithValue(service),
        appConfigProvider.overrideWithValue(const AppConfig()),
        readonlyModeProvider.overrideWith(_NotReadOnly.new),
        hapticFeedbackProvider.overrideWith(_NoHaptics.new),
      ],
    );
    addTearDown(container.dispose);

    router = RootStackRouter.build(
      routes: [
        AutoRoute(
          initial: true,
          page: PageInfo(
            'Timeline',
            builder: (_) => const Timeline(
              withScrubber: false,
              groupBy: GroupAssetsBy.none,
              bottomSheet: null,
              appBar: SliverToBoxAdapter(child: SizedBox.shrink()),
            ),
          ),
        ),
        AutoRoute(
          path: '/over',
          page: PageInfo('Over', builder: (_) => const Scaffold(body: Text('a page over the timeline'))),
        ),
      ],
    );

    await tester.pumpWidget(
      UncontrolledProviderScope(
        container: container,
        child: MaterialApp.router(routerConfig: router.config()),
      ),
    );
    await tester.pump();
    await tester.pump();
    // (thumbnails fail to load)
    tester.takeException();
  }

  Finder tile(int index) => find.byType(ThumbnailTile).at(index);

  Set<String> selectedIds() => container.read(multiSelectProvider).selectedAssets.map((a) => a.id).toSet();

  Future<void> settle(WidgetTester tester) async {
    await tester.pump(const Duration(milliseconds: 400));
    tester.takeException();
  }

  testWidgets('a long press selects, also while selecting', (tester) async {
    await pumpTimeline(tester);

    await tester.longPress(tile(0));
    await settle(tester);
    expect(selectedIds(), {'a0'});

    await tester.longPress(tile(2));
    await settle(tester);
    expect(selectedIds(), {'a0', 'a2'});
  });

  testWidgets('a long press does not deselect', (tester) async {
    await pumpTimeline(tester);

    await tester.longPress(tile(0));
    await settle(tester);
    await tester.longPress(tile(1));
    await settle(tester);
    await tester.longPress(tile(0));
    await settle(tester);

    expect(selectedIds(), {'a0', 'a1'});
  });

  testWidgets('a drag keeps what was selected before it, once its range no longer covers it', (tester) async {
    await pumpTimeline(tester);

    // selected before: a1
    await tester.longPress(tile(1));
    await settle(tester);

    // hold on a0, drag over a1 and a2, then back to a0
    final gesture = await tester.startGesture(tester.getCenter(tile(0)));
    await tester.pump(kLongPressTimeout + const Duration(milliseconds: 50));
    await gesture.moveTo(tester.getCenter(tile(1)));
    await tester.pump();
    await gesture.moveTo(tester.getCenter(tile(2)));
    await tester.pump();
    expect(selectedIds(), {'a0', 'a1', 'a2'});

    await gesture.moveTo(tester.getCenter(tile(0)));
    await tester.pump();
    await gesture.up();
    await settle(tester);

    expect(selectedIds(), {'a0', 'a1'});
  });

  testWidgets('the back button leaves a page opened over the timeline while selecting, keeping the selection', (
    tester,
  ) async {
    await pumpTimeline(tester);
    await tester.longPress(tile(0));
    await settle(tester);

    unawaited(router.pushPath('/over'));
    await tester.pumpAndSettle();
    expect(find.text('a page over the timeline'), findsOneWidget);

    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    tester.takeException();

    expect(find.text('a page over the timeline'), findsNothing);
    expect(selectedIds(), {'a0'});

    // and on the timeline itself, it ends selecting
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    tester.takeException();
    expect(selectedIds(), isEmpty);
  });
}
