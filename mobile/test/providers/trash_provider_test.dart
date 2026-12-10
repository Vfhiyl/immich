import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/presentation/actions/trash.action.dart';
import 'package:immich_mobile/providers/background_sync.provider.dart';
import 'package:immich_mobile/providers/trash.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:mocktail/mocktail.dart';

import '../fixtures/asset.stub.dart';
import '../service.mocks.dart';

LocalAsset _local(String id, DateTime createdAt, {String? checksum}) =>
    LocalAssetStub.image1.copyWith(id: id, createdAt: createdAt, checksum: checksum);

RemoteAsset _remote(String id, DateTime createdAt, {String? checksum, String? localId, String ownerId = 'me'}) =>
    RemoteAsset(
      id: id,
      localId: localId,
      name: '$id.jpg',
      ownerId: ownerId,
      checksum: checksum ?? 'checksum-$id',
      type: AssetType.image,
      createdAt: createdAt,
      updatedAt: createdAt,
      deletedAt: DateTime(2026, 12, 1),
      isEdited: false,
    );

DeviceTrashEntry _entry(LocalAsset asset) => (
  asset: asset,
  expiresAt: DateTime(2026, 12, 30),
  size: 1000,
  uri: 'content://media/external/images/media/${asset.id}',
);

void main() {
  group('trashBuckets', () {
    final assets = [
      _local('a', DateTime(2026, 11, 20, 23, 59)),
      _local('b', DateTime(2026, 11, 20, 0, 1)),
      _local('c', DateTime(2026, 11, 19, 12)),
      _local('d', DateTime(2026, 10, 3)),
    ];

    test('one bucket for each day the assets were taken on, as the device tells the time', () {
      expect(trashBuckets(assets, GroupAssetsBy.day), [
        TimeBucket(date: DateTime(2026, 11, 20), assetCount: 2),
        TimeBucket(date: DateTime(2026, 11, 19), assetCount: 1),
        TimeBucket(date: DateTime(2026, 10, 3), assetCount: 1),
      ]);
    });

    test('one for each month', () {
      expect(trashBuckets(assets, GroupAssetsBy.month), [
        TimeBucket(date: DateTime(2026, 11), assetCount: 3),
        TimeBucket(date: DateTime(2026, 10), assetCount: 1),
      ]);
    });

    test('one for all of them, ungrouped; none for no assets', () {
      expect(trashBuckets(assets, GroupAssetsBy.none), [const Bucket(assetCount: 4)]);
      expect(trashBuckets(const [], GroupAssetsBy.day), isEmpty);
    });
  });

  group('mergeTrash', () {
    test('a photo in both trashes is one item: the server one, with the device copy as its local one', () {
      final server = _remote('r1', DateTime(2026, 11, 20, 10), checksum: 'same');
      final device = _local('7', DateTime(2026, 11, 20, 10), checksum: 'same');

      final merged = mergeTrash([server], [_entry(device)]);

      expect(merged, hasLength(1));
      final item = merged.single as RemoteAsset;
      expect(item.id, 'r1');
      expect(item.localId, '7');
    });

    test('keeps those in one trash only, most recently taken first', () {
      final serverOnly = _remote('r1', DateTime(2026, 11, 20, 9));
      final hashedDeviceOnly = _local('7', DateTime(2026, 11, 20, 12), checksum: 'not on the server');
      final unknownDeviceOnly = _local('8', DateTime(2026, 11, 20, 11));

      final merged = mergeTrash([serverOnly], [_entry(hashedDeviceOnly), _entry(unknownDeviceOnly)]);

      expect(merged.map((asset) => asset.localId ?? asset.remoteId), ['7', '8', 'r1']);
      expect(merged[0], isA<LocalAsset>());
      expect(merged[2], isA<RemoteAsset>());
    });

    test('pairs a device copy with one server copy only', () {
      final device = _local('7', DateTime(2026, 11, 20), checksum: 'same');
      final merged = mergeTrash(
        [
          _remote('r1', DateTime(2026, 11, 20), checksum: 'same'),
          _remote('r2', DateTime(2026, 11, 20), checksum: 'same', ownerId: 'partner'),
        ],
        [_entry(device)],
      );

      expect(merged.where((asset) => asset.localId == '7'), hasLength(1));
      expect(merged, hasLength(2));
    });
  });

  group('trashItems', () {
    test('the copies of each item to change: the user\'s in the server\'s trash, those in the device\'s trash', () {
      final items = trashItems(
        [
          _remote('both', DateTime(2026), localId: '7'),
          _remote('server only, with a copy still on the device', DateTime(2026), localId: '8'),
          _remote('of a partner', DateTime(2026), ownerId: 'partner'),
          _local('9', DateTime(2026)),
        ],
        userId: 'me',
        deviceTrash: [_entry(_local('7', DateTime(2026))), _entry(_local('9', DateTime(2026)))],
      );

      expect(items, [
        (remoteId: 'both', deviceId: '7'),
        (remoteId: 'server only, with a copy still on the device', deviceId: null),
        (remoteId: null, deviceId: '9'),
      ]);
    });

    test('finds the device copy of a server item by checksum, as the viewer shows it without', () {
      final items = trashItems(
        [_remote('r1', DateTime(2026), checksum: 'same')],
        userId: 'me',
        deviceTrash: [_entry(_local('7', DateTime(2026), checksum: 'same'))],
      );

      expect(items, [(remoteId: 'r1', deviceId: '7')]);
    });
  });

  group('deviceTrashPlaybackUri', () {
    final copy = _entry(_local('7', DateTime(2026), checksum: 'same'));
    String? uriOf(BaseAsset asset, {TimelineOrigin origin = TimelineOrigin.trash, bool android = true}) =>
        deviceTrashPlaybackUri(asset, origin: origin, entries: [copy], android: android);

    test('plays an item of the trash from its copy in the device\'s trash, by id or (reloaded) by checksum', () {
      expect(uriOf(_local('7', DateTime(2026))), copy.uri);
      expect(uriOf(_remote('r1', DateTime(2026), localId: '7')), copy.uri);
      expect(uriOf(_remote('r1', DateTime(2026), checksum: 'same')), copy.uri);
      expect(uriOf(_remote('r2', DateTime(2026))), isNull);
    });

    test('only in the trash, and on Android', () {
      expect(uriOf(_local('7', DateTime(2026)), origin: TimelineOrigin.main), isNull);
      expect(uriOf(_local('7', DateTime(2026)), android: false), isNull);
      expect(
        deviceTrashPlaybackUri(_local('7', DateTime(2026)), origin: TimelineOrigin.trash, entries: null, android: true),
        isNull,
      );
    });

    test('not for a motion photo whose device copy is not known as one (the server\'s plays)', () {
      final motion = _remote(
        'r1',
        DateTime(2026),
        checksum: 'same',
      ).copyWith(type: AssetType.image, livePhotoVideoId: 'video');
      expect(motion.isMotionPhoto, isTrue);
      expect(uriOf(motion), isNull);
    });
  });

  group('TrashTimeline', () {
    late StreamController<List<Bucket>> serverBuckets;
    late List<BaseAsset> serverAssets;
    late TrashTimeline timeline;

    setUp(() {
      serverBuckets = StreamController<List<Bucket>>.broadcast();
      serverAssets = [];
      timeline = TrashTimeline(
        (
          assetSource: (index, count) async => serverAssets.skip(index).take(count).toList(),
          bucketSource: () => serverBuckets.stream,
          origin: TimelineOrigin.trash,
        ),
        GroupAssetsBy.day,
        [_entry(_local('7', DateTime(2026, 11, 20, 12), checksum: 'same'))],
      );
      addTearDown(() async {
        await timeline.dispose();
        await serverBuckets.close();
      });
    });

    test('shows the trash as one once the server\'s is read, to each who listens, and as either changes', () async {
      final first = <List<Bucket>>[];
      final second = <List<Bucket>>[];
      final subscriptions = [
        timeline.service.watchBuckets().listen(first.add),
        timeline.service.watchBuckets().listen(second.add),
      ];
      await pumpEventQueue();
      expect(first, isEmpty, reason: 'the server\'s trash is not read yet');

      serverAssets = [_remote('r1', DateTime(2026, 11, 20, 10), checksum: 'same')];
      serverBuckets.add([TimeBucket(date: DateTime(2026, 11, 20), assetCount: 1)]);
      await pumpEventQueue();
      expect(timeline.assets.single.localId, '7');

      timeline.updateDevice(const []);
      await pumpEventQueue();
      expect(timeline.assets.single.localId, isNull);

      for (final subscription in subscriptions) {
        await subscription.cancel();
      }
      final expected = [
        [TimeBucket(date: DateTime(2026, 11, 20), assetCount: 1)],
        [TimeBucket(date: DateTime(2026, 11, 20), assetCount: 1)],
      ];
      expect(first, expected);
      expect(second, expected);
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

    test('restores in the batches it is told, telling the progress, then reads the trash again and syncs', () async {
      await container.read(deviceTrashProvider.future);
      final progress = <int>[];

      final restored = await container
          .read(deviceTrashProvider.notifier)
          .restore(['id0', 'id1', 'id2', 'id3', 'id4'], batchSize: 2, onProgress: progress.add);

      expect(restored, ['id0', 'id1', 'id2', 'id3', 'id4']);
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

      expect(deleted, ['id0', 'id1']);
      expect(progress, [2]);
      expect(repository.requests, hasLength(2));
      expect(shownIds(), ['id2', 'id3', 'id4']);
    });

    test('does not sync when nothing was restored', () async {
      await container.read(deviceTrashProvider.future);
      repository.declineFrom = 0;

      expect(await container.read(deviceTrashProvider.notifier).restore(['id0'], batchSize: 2), isEmpty);
      verifyNever(() => sync.syncLocal(full: any(named: 'full')));
    });
  });
}

/// A device's trash of [ids]; requests from [declineFrom] on are not allowed
class _FakeRepository implements DeviceTrashRepository {
  _FakeRepository(List<String> ids) : _ids = [...ids];

  final List<String> _ids;
  final requests = <List<String>>[];
  int? declineFrom;

  @override
  Future<List<DeviceTrashEntry>> getAll() async => [for (final id in _ids) _entry(_local(id, DateTime(2026, 11, 20)))];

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
