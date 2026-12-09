import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/platform/native_sync_api.g.dart';
import 'package:immich_mobile/providers/background_sync.provider.dart';
import 'package:immich_mobile/providers/device_trash.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:mocktail/mocktail.dart';

import '../fixtures/asset.stub.dart';
import '../service.mocks.dart';

LocalAsset _taken(String id, DateTime createdAt) => LocalAssetStub.image1.copyWith(id: id, createdAt: createdAt);

void main() {
  group('deviceTrashBuckets', () {
    final assets = [
      _taken('a', DateTime(2026, 11, 20, 23, 59)),
      _taken('b', DateTime(2026, 11, 20, 0, 1)),
      _taken('c', DateTime(2026, 11, 19, 12)),
      _taken('d', DateTime(2026, 10, 3)),
    ];

    test('one bucket for each day the assets were taken on, as the device tells the time', () {
      expect(deviceTrashBuckets(assets, GroupAssetsBy.day), [
        TimeBucket(date: DateTime(2026, 11, 20), assetCount: 2),
        TimeBucket(date: DateTime(2026, 11, 19), assetCount: 1),
        TimeBucket(date: DateTime(2026, 10, 3), assetCount: 1),
      ]);
    });

    test('one for each month', () {
      expect(deviceTrashBuckets(assets, GroupAssetsBy.month), [
        TimeBucket(date: DateTime(2026, 11), assetCount: 3),
        TimeBucket(date: DateTime(2026, 10), assetCount: 1),
      ]);
    });

    test('one for all of them, ungrouped', () {
      expect(deviceTrashBuckets(assets, GroupAssetsBy.none), [const Bucket(assetCount: 4)]);
    });

    test('none for no assets', () {
      expect(deviceTrashBuckets(const [], GroupAssetsBy.day), isEmpty);
    });
  });

  group('DeviceTrashTimeline', () {
    test('tells its buckets to each who listens, now and as they change', () async {
      final timeline = DeviceTrashTimeline(GroupAssetsBy.day);
      addTearDown(timeline.dispose);
      final day = DateTime(2026, 11, 20, 12);
      DeviceTrashEntry entry(String id) => (asset: _taken(id, day), expiresAt: day, size: 1);
      timeline.update([entry('a')]);

      final first = <List<Bucket>>[];
      final second = <List<Bucket>>[];
      final subscriptions = [
        timeline.service.watchBuckets().listen(first.add),
        timeline.service.watchBuckets().listen(second.add),
      ];
      await pumpEventQueue();
      timeline.update([entry('a'), entry('b')]);
      await pumpEventQueue();
      for (final subscription in subscriptions) {
        await subscription.cancel();
      }

      final expected = [
        [TimeBucket(date: DateTime(2026, 11, 20), assetCount: 1)],
        [TimeBucket(date: DateTime(2026, 11, 20), assetCount: 2)],
      ];
      expect(first, expected);
      expect(second, expected);
    });
  });

  group('DeviceTrashRepository', () {
    test('reads when each item expires, in seconds since epoch, and the bytes it takes', () async {
      final api = MockNativeSyncApi();
      when(api.getDeviceTrash).thenAnswer(
        (_) async => [
          DeviceTrashItem(
            asset: PlatformAsset(
              id: '7',
              name: 'a.jpg',
              type: 1,
              createdAt: 1795104000,
              durationMs: 0,
              orientation: 0,
              isFavorite: false,
              playbackStyle: PlatformAssetPlaybackStyle.image,
            ),
            expiresAt: 1797696000,
            size: 5596,
          ),
        ],
      );

      final [entry] = await DeviceTrashRepository(api).getAll();

      expect(entry.asset.id, '7');
      expect(entry.asset.name, 'a.jpg');
      expect(entry.asset.createdAt, DateTime.fromMillisecondsSinceEpoch(1795104000 * 1000, isUtc: true));
      expect(entry.expiresAt, DateTime.fromMillisecondsSinceEpoch(1797696000 * 1000, isUtc: true));
      expect(entry.size, 5596);
    });
  });

  group('DeviceTrashNotifier', () {
    late _FakeRepository repository;
    late MockBackgroundSyncManager sync;
    late ProviderContainer container;

    setUp(() {
      repository = _FakeRepository(List.generate(5, (i) => 'id$i'));
      sync = MockBackgroundSyncManager();
      when(() => sync.syncLocal(full: any(named: 'full'))).thenAnswer((_) async {});
      container = ProviderContainer(
        overrides: [
          deviceTrashRepositoryProvider.overrideWithValue(repository),
          backgroundSyncProvider.overrideWithValue(sync),
        ],
      );
      addTearDown(container.dispose);
      // (kept alive through the test)
      container.listen(deviceTrashProvider, (_, _) {});
    });

    List<String> shownIds() => [for (final entry in container.read(deviceTrashProvider).value!) entry.asset.id];

    test('lists the trash, most recently taken first', () async {
      await container.read(deviceTrashProvider.future);
      expect(shownIds(), ['id4', 'id3', 'id2', 'id1', 'id0']);
    });

    test('restores in the batches it is told, telling the progress, then reads the trash again and syncs', () async {
      await container.read(deviceTrashProvider.future);
      final progress = <int>[];

      final restored = await container
          .read(deviceTrashProvider.notifier)
          .restore(['id0', 'id1', 'id2', 'id3', 'id4'], batchSize: 2, onProgress: progress.add);

      expect(restored, 5);
      expect(progress, [2, 4, 5]);
      expect(repository.requests, [
        ['id0', 'id1'],
        ['id2', 'id3'],
        ['id4'],
      ]);
      expect(shownIds(), isEmpty);
      verify(() => sync.syncLocal(full: any(named: 'full'))).called(1);
    });

    test('stops when the user does not allow a batch', () async {
      await container.read(deviceTrashProvider.future);
      repository.declineFrom = 1;
      final progress = <int>[];

      final deleted = await container
          .read(deviceTrashProvider.notifier)
          .delete(['id0', 'id1', 'id2', 'id3', 'id4'], batchSize: 2, onProgress: progress.add);

      expect(deleted, 2);
      expect(progress, [2]);
      expect(repository.requests, hasLength(2));
      expect(shownIds(), ['id4', 'id3', 'id2']);
    });

    test('does not sync when nothing was restored', () async {
      await container.read(deviceTrashProvider.future);
      repository.declineFrom = 0;

      expect(await container.read(deviceTrashProvider.notifier).restore(['id0'], batchSize: 2), 0);
      verifyNever(() => sync.syncLocal(full: any(named: 'full')));
    });
  });
}

/// A device's trash: [ids] taken one minute apart, in order; requests from [declineFrom] on are not allowed
class _FakeRepository implements DeviceTrashRepository {
  _FakeRepository(List<String> ids) : _ids = [...ids];

  final List<String> _ids;
  final requests = <List<String>>[];
  int? declineFrom;

  @override
  Future<List<DeviceTrashEntry>> getAll() async => [
    for (final id in _ids)
      (
        asset: _taken(id, DateTime(2026, 11, 20).add(Duration(minutes: int.parse(id.substring(2))))),
        expiresAt: DateTime(2026, 12, 20),
        size: 1000,
      ),
  ];

  Future<List<String>> _change(List<String> batch) async {
    requests.add(batch);
    if (declineFrom != null && requests.length > declineFrom!) {
      return const [];
    }
    _ids.removeWhere(batch.contains);
    return batch;
  }

  @override
  Future<List<String>> restore(List<String> ids) => _change(ids);

  @override
  Future<List<String>> delete(List<String> ids) => _change(ids);
}
