import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/presentation/widgets/asset_viewer/video_viewer.widget.dart';
import 'package:immich_mobile/providers/infrastructure/storage.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/providers/trash.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:mocktail/mocktail.dart';
import 'package:native_video_player/native_video_player.dart';

import '../../../infrastructure/repository.mock.dart';
import '../../../unit/factories/local_asset_factory.dart';
import '../../../unit/factories/remote_asset_factory.dart';
import '../../../unit/presentation/presentation_context.dart';

class _MockTimelineService extends Mock implements TimelineService {}

void main() {
  late PresentationContext context;
  late MockStorageRepository storage;
  late _MockTimelineService timeline;

  final local = LocalAssetFactory.create(id: 'local-1').copyWith(type: .video, playbackStyle: .video);
  final remote = RemoteAssetFactory.create(type: .video, localId: local.id);

  setUp(() async {
    context = await PresentationContext.create();
    storage = MockStorageRepository();
    timeline = _MockTimelineService();
    when(() => timeline.origin).thenReturn(TimelineOrigin.main);
    final assets = context.service.asset.service;
    when(() => assets.getAsset(remote)).thenAnswer((_) async => remote);
    when(() => assets.getAsset(local)).thenAnswer((_) async => local);
    when(() => assets.getLocalAsset(local.id)).thenAnswer((_) async => local);
  });

  tearDown(() async {
    await context.dispose();
  });

  Future<VideoSource?> pumpViewer(WidgetTester tester, BaseAsset asset) async {
    await tester.pumpTestWidget(
      context,
      NativeVideoViewer(asset: asset, image: const SizedBox()),
      overrides: [
        storageRepositoryProvider.overrideWithValue(storage),
        timelineServiceProvider.overrideWithValue(timeline),
      ],
      expectSettle: false,
    );
    return tester.state<NativeVideoViewerState>(find.byType(NativeVideoViewer)).videoSource;
  }

  testWidgets('plays the local file when it exists', (tester) async {
    final file = File('/videos/local-1.mp4');
    when(() => storage.getFileForAsset(local.id)).thenAnswer((_) async => file);

    final source = await pumpViewer(tester, remote);

    expect(source?.type, VideoSourceType.file);
    expect(source?.path, endsWith(file.path));
  });

  testWidgets('plays the server copy when the local file cannot be read', (tester) async {
    when(() => storage.getFileForAsset(local.id)).thenAnswer((_) async => null);

    final source = await pumpViewer(tester, remote);

    expect(source?.type, VideoSourceType.network);
    expect(source?.path, endsWith('/assets/${remote.id}/video/playback'));
  });

  testWidgets('gives up when a local only asset has no file', (tester) async {
    when(() => storage.getFileForAsset(local.id)).thenAnswer((_) async => null);

    final source = await pumpViewer(tester, local);

    expect(source, isNull);
  });

  testWidgets('plays an item of the trash from its copy in the device\'s trash, which cannot be opened by path', (
    tester,
  ) async {
    const uri = 'content://media/external/video/media/local-1';
    when(() => timeline.origin).thenReturn(TimelineOrigin.trash);
    when(() => storage.getFileForAsset(local.id)).thenAnswer((_) async => null);

    await tester.pumpTestWidget(
      context,
      NativeVideoViewer(asset: local, image: const SizedBox()),
      overrides: [
        storageRepositoryProvider.overrideWithValue(storage),
        timelineServiceProvider.overrideWithValue(timeline),
        deviceTrashProvider.overrideWith(
          () => _DeviceTrash([(asset: local, expiresAt: DateTime(2026, 12, 30), size: 1, uri: uri)]),
        ),
      ],
      expectSettle: false,
    );
    final source = await tester.state<NativeVideoViewerState>(find.byType(NativeVideoViewer)).videoSource;

    expect(source?.type, VideoSourceType.file);
    expect(source?.path, uri);
  });
}

/// The device's trash, read already (as the trash's page has)
class _DeviceTrash extends DeviceTrashNotifier {
  _DeviceTrash(this._entries);

  final List<DeviceTrashEntry> _entries;

  @override
  Future<List<DeviceTrashEntry>> build() {
    state = AsyncData(_entries);
    return SynchronousFuture(_entries);
  }
}
