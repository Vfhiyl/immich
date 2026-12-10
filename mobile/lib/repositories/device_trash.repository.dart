import 'dart:convert';

import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/data/db/main/database.dart';
import 'package:immich_mobile/data/db/main/removed_local_checksum.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/local_sync.service.dart';
import 'package:immich_mobile/platform/native_sync_api.g.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/providers/infrastructure/platform.provider.dart';

/// A photo or video in the device's trash: [expiresAt], when the system deletes it for good; [size], the bytes it
/// still takes; [uri], its content URI, to open it by (only the app that trashed it can open its file by path). Its
/// asset has the checksum Immich knew before it went to the trash (else none: its file cannot be read there by path to
/// hash it)
typedef DeviceTrashEntry = ({LocalAsset asset, DateTime expiresAt, int size, String uri});

final deviceTrashRepositoryProvider = Provider(
  (ref) => DeviceTrashRepository(ref.watch(nativeSyncApiProvider), ref.watch(driftProvider)),
);

/// The device's trash (Android 11 and later), whichever app trashed what is in it: read from the device's media, as
/// the files of others' items in the trash cannot be opened by path
class DeviceTrashRepository {
  const DeviceTrashRepository(this._api, this._db);

  final NativeSyncApi _api;
  final Drift _db;

  /// What is in the trash, with the checksums Immich knew of (forgetting those of assets no longer in it)
  Future<List<DeviceTrashEntry>> getAll() async {
    final items = await _api.getDeviceTrash();
    final ids = jsonEncode([for (final item in items) item.asset.id]);
    final checksums = await _db.transaction(() async {
      await _db.customStatement(
        'DELETE FROM ${RemovedLocalChecksum.table} WHERE id NOT IN (SELECT value FROM json_each(?))',
        [ids],
      );
      final rows = await _db.customSelect('SELECT id, checksum FROM ${RemovedLocalChecksum.table}').get();
      return {for (final row in rows) row.read<String>('id'): row.read<String>('checksum')};
    });
    return [
      for (final item in items)
        (
          asset: item.asset.toLocalAsset().copyWith(checksum: checksums[item.asset.id]),
          expiresAt: DateTime.fromMillisecondsSinceEpoch(item.expiresAt * 1000, isUtc: true),
          size: item.size,
          uri: item.uri,
        ),
    ];
  }

  /// Restores [ids] with one request of the system (which may ask the user to allow it): those restored
  Future<List<String>> restore(List<String> ids) => _api.restoreFromDeviceTrash(ids);

  /// Deletes [ids] for good with one request of the system (which may ask the user to allow it): those deleted
  Future<List<String>> delete(List<String> ids) => _api.removeFromDevice(ids, false);
}
