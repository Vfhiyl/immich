import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/constants/enums.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/infrastructure/repositories/local_asset.repository.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/repositories/asset_media.repository.dart';

final cleanupServiceProvider = Provider<CleanupService>((ref) {
  return CleanupService(ref.watch(driftProvider).localAssetRepository, ref.watch(assetMediaRepositoryProvider));
});

class CleanupService {
  static final int _deleteBatchSize = CurrentPlatform.isAndroid ? 2000 : 10000;

  final LocalAssetRepository _localAssetRepository;
  final AssetMediaRepository _assetMediaRepository;

  const CleanupService(this._localAssetRepository, this._assetMediaRepository);

  Future<RemovalCandidatesResult> getRemovalCandidates(
    String userId,
    DateTime cutoffDate, {
    AssetKeepType keepMediaType = AssetKeepType.none,
    bool keepFavorites = true,
    Set<String> keepAlbumIds = const {},
  }) {
    return _localAssetRepository.getRemovalCandidates(
      userId,
      cutoffDate,
      keepMediaType: keepMediaType,
      keepFavorites: keepFavorites,
      keepAlbumIds: keepAlbumIds,
    );
  }

  /// Removes the device copies of [localIds], to the device's trash where there is one, or at once when [permanently]:
  /// [batchSize] at a time (each one a request of the system, which may ask the user to allow it), telling
  /// [onProgress] how many are removed after each. Stops when the user does not allow a batch (none of it removed)
  Future<int> deleteLocalAssets(
    List<String> localIds, {
    bool permanently = false,
    int? batchSize,
    void Function(int removed)? onProgress,
  }) async {
    if (localIds.isEmpty) {
      return 0;
    }

    final size = batchSize ?? _deleteBatchSize;
    int deletedCount = 0;

    for (int index = 0; index < localIds.length; index += size) {
      final batch = localIds.sublist(index, (index + size).clamp(0, localIds.length));

      final deletedIds = await _assetMediaRepository.deleteAll(batch, trash: !permanently);
      if (deletedIds.isEmpty) {
        break;
      }
      await _localAssetRepository.deleteAssets(deletedIds);
      deletedCount += deletedIds.length;
      onProgress?.call(deletedCount);
    }

    return deletedCount;
  }

  /// Returns album IDs that should be kept by default (e.g., messaging app albums)
  Set<String> getDefaultKeepAlbumIds(List<(String id, String name)> albums) {
    // An album of Android is the folder of its files: WeChat saves to Pictures/WeiXin, QQ to Pictures/QQ (WhatsApp
    // to "WhatsApp Images", Telegram and Signal to Pictures/Telegram and Pictures/Signal)
    const messagingApps = [
      'whatsapp',
      'telegram',
      'signal',
      'messenger',
      'viber',
      'wechat',
      'weixin',
      '微信',
      'qq',
      'line',
    ];

    final toKeep = <String>{};
    for (final (id, name) in albums) {
      final albumName = name.toLowerCase();
      if (messagingApps.any((app) => albumName.contains(app))) {
        toKeep.add(id);
      }
    }
    return toKeep;
  }
}
