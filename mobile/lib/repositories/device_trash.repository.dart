import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/local_sync.service.dart';
import 'package:immich_mobile/platform/native_sync_api.g.dart';
import 'package:immich_mobile/providers/infrastructure/platform.provider.dart';

/// A photo or video in the device's trash: [expiresAt], when the system deletes it for good; [size], the bytes it
/// still takes
typedef DeviceTrashEntry = ({LocalAsset asset, DateTime expiresAt, int size});

final deviceTrashRepositoryProvider = Provider((ref) => DeviceTrashRepository(ref.watch(nativeSyncApiProvider)));

/// The device's trash (Android 11 and later), whichever app trashed what is in it: read from the device's media, as
/// the files of others' items in the trash cannot be opened
class DeviceTrashRepository {
  const DeviceTrashRepository(this._api);

  final NativeSyncApi _api;

  Future<List<DeviceTrashEntry>> getAll() async {
    final items = await _api.getDeviceTrash();
    return [
      for (final item in items)
        (
          asset: item.asset.toLocalAsset(),
          expiresAt: DateTime.fromMillisecondsSinceEpoch(item.expiresAt * 1000, isUtc: true),
          size: item.size,
        ),
    ];
  }

  /// Restores [ids] with one request of the system (which may ask the user to allow it): those restored
  Future<List<String>> restore(List<String> ids) => _api.restoreFromDeviceTrash(ids);

  /// Deletes [ids] for good with one request of the system (which may ask the user to allow it): those deleted
  Future<List<String>> delete(List<String> ids) => _api.removeFromDevice(ids, false);
}
