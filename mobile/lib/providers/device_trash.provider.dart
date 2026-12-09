import 'dart:async';
import 'dart:math' as math;

import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/providers/background_sync.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:immich_mobile/repositories/permission.repository.dart';

/// Whether the device has a trash Immich can show: Android 11 and later (Photos does not let apps read its Recently
/// Deleted album; Android 10 has no trash)
final deviceTrashSupportedProvider = FutureProvider<bool>((ref) async {
  if (!CurrentPlatform.isAndroid) {
    return false;
  }
  return await ref.watch(permissionRepositoryProvider).getAndroidSdkVersion() >= 30;
});

/// What is in the device's trash, most recently taken first (as the server's trash)
final deviceTrashProvider = AsyncNotifierProvider.autoDispose<DeviceTrashNotifier, List<DeviceTrashEntry>>(
  DeviceTrashNotifier.new,
);

class DeviceTrashNotifier extends AutoDisposeAsyncNotifier<List<DeviceTrashEntry>> {
  @override
  Future<List<DeviceTrashEntry>> build() => _load();

  Future<List<DeviceTrashEntry>> _load() async {
    final entries = await ref.read(deviceTrashRepositoryProvider).getAll();
    entries.sort((a, b) => b.asset.createdAt.compareTo(a.asset.createdAt));
    return entries;
  }

  /// Reads the trash again (other apps change it too), keeping what is shown meanwhile
  Future<void> refresh() async {
    try {
      state = AsyncData(await _load());
    } catch (error, stack) {
      state = AsyncError(error, stack);
    }
  }

  /// Restores [ids], [batchSize] at a time (each a request of the system, which may ask the user to allow it),
  /// telling [onProgress] how many are restored after each: stops when the user does not allow one. Returns how many
  /// were restored; the device's sync then shows them again in the timeline
  Future<int> restore(List<String> ids, {required int batchSize, void Function(int restored)? onProgress}) async {
    final restored = await _inBatches(ids, ref.read(deviceTrashRepositoryProvider).restore, batchSize, onProgress);
    if (restored > 0) {
      unawaited(ref.read(backgroundSyncProvider).syncLocal());
    }
    return restored;
  }

  /// Deletes [ids] for good, as [restore] restores them
  Future<int> delete(List<String> ids, {required int batchSize, void Function(int deleted)? onProgress}) =>
      _inBatches(ids, ref.read(deviceTrashRepositoryProvider).delete, batchSize, onProgress);

  Future<int> _inBatches(
    List<String> ids,
    Future<List<String>> Function(List<String> batch) change,
    int batchSize,
    void Function(int done)? onProgress,
  ) async {
    var done = 0;
    try {
      for (var index = 0; index < ids.length; index += batchSize) {
        final changed = await change(ids.sublist(index, math.min(index + batchSize, ids.length)));
        if (changed.isEmpty) {
          // the user did not allow it
          break;
        }
        done += changed.length;
        onProgress?.call(done);
      }
    } finally {
      await refresh();
    }
    return done;
  }
}

/// The timeline of the device's trash: its [assets] (most recently taken first), grouped as the user's timelines;
/// [update] shows what is in the trash now
class DeviceTrashTimeline {
  DeviceTrashTimeline(this._groupBy) {
    service = TimelineService((
      assetSource: (index, count) async => _assets.sublist(index, math.min(index + count, _assets.length)),
      bucketSource: _watchBuckets,
      origin: TimelineOrigin.deviceTrash,
    ));
  }

  final GroupAssetsBy _groupBy;
  // (listened to more than once: by the service, and by the timeline's widgets)
  final _buckets = StreamController<List<Bucket>>.broadcast();
  List<Bucket> _latest = const [];
  List<BaseAsset> _assets = const [];
  late final TimelineService service;

  void update(List<DeviceTrashEntry> entries) {
    _assets = [for (final entry in entries) entry.asset];
    _latest = deviceTrashBuckets(_assets, _groupBy);
    _buckets.add(_latest);
  }

  /// The buckets now, then as they change
  Stream<List<Bucket>> _watchBuckets() async* {
    yield _latest;
    yield* _buckets.stream;
  }

  Future<void> dispose() async {
    await service.dispose();
    await _buckets.close();
  }
}

/// The buckets of [assets] (most recently taken first): one per day or month they were taken on (as the device
/// tells the time), or one for all of them
List<Bucket> deviceTrashBuckets(List<BaseAsset> assets, GroupAssetsBy groupBy) {
  if (assets.isEmpty) {
    return const [];
  }
  if (groupBy != GroupAssetsBy.day && groupBy != GroupAssetsBy.month) {
    return [Bucket(assetCount: assets.length)];
  }

  DateTime keyOf(BaseAsset asset) {
    final local = asset.createdAt.toLocal();
    return groupBy == GroupAssetsBy.day
        ? DateTime(local.year, local.month, local.day)
        : DateTime(local.year, local.month);
  }

  final buckets = <Bucket>[];
  var date = keyOf(assets.first);
  var count = 0;
  for (final asset in assets) {
    final key = keyOf(asset);
    if (key != date) {
      buckets.add(TimeBucket(date: date, assetCount: count));
      date = key;
      count = 0;
    }
    count++;
  }
  buckets.add(TimeBucket(date: date, assetCount: count));
  return buckets;
}
