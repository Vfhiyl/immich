import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/platform/native_sync_api.g.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:mocktail/mocktail.dart';

import '../../service.mocks.dart';
import '../repository_context.dart';

PlatformAsset _trashed(String id) => PlatformAsset(
  id: id,
  name: '$id.jpg',
  type: 1,
  createdAt: 1795104000,
  durationMs: 0,
  orientation: 0,
  isFavorite: false,
  playbackStyle: PlatformAssetPlaybackStyle.image,
);

void main() {
  late MediumRepositoryContext ctx;
  late MockNativeSyncApi api;
  late DeviceTrashRepository sut;

  setUp(() {
    ctx = MediumRepositoryContext();
    api = MockNativeSyncApi();
    sut = DeviceTrashRepository(api, ctx.db);
  });

  tearDown(() async {
    await ctx.dispose();
  });

  void deviceTrash(List<String> ids) => when(api.getDeviceTrash).thenAnswer(
    (_) async => [
      for (final id in ids)
        DeviceTrashItem(
          asset: _trashed(id),
          expiresAt: 1797696000,
          size: 5596,
          uri: 'content://media/external/images/media/$id',
        ),
    ],
  );

  Future<void> removeRow(String id) => (ctx.db.delete(ctx.db.localAssetEntity)..where((row) => row.id.equals(id))).go();

  test('knows what an item of the trash is by the checksum its row had, however the row went', () async {
    await ctx.newLocalAsset(id: '7', checksum: 'hashed');
    await ctx.newLocalAsset(id: '8', checksumOption: const .none());
    await removeRow('7');
    await removeRow('8');
    deviceTrash(['7', '8', '9']);

    final entries = await sut.getAll();

    expect({for (final entry in entries) entry.asset.id: entry.asset.checksum}, {'7': 'hashed', '8': null, '9': null});
    final first = entries.first;
    expect(first.expiresAt, DateTime.fromMillisecondsSinceEpoch(1797696000 * 1000, isUtc: true));
    expect(first.size, 5596);
    expect(first.uri, 'content://media/external/images/media/7');
    expect(first.asset.createdAt, DateTime.fromMillisecondsSinceEpoch(1795104000 * 1000, isUtc: true));
  });

  test('forgets the checksums of assets no longer in the trash (restored, or deleted for good)', () async {
    await ctx.newLocalAsset(id: '7', checksum: 'hashed');
    await removeRow('7');
    deviceTrash([]);
    await sut.getAll();

    // back in the trash: no longer known
    deviceTrash(['7']);
    final [entry] = await sut.getAll();
    expect(entry.asset.checksum, isNull);
  });
}
