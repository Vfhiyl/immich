import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/infrastructure/repositories/search_api.repository.dart';
import 'package:immich_mobile/providers/background_sync.provider.dart';
import 'package:immich_mobile/repositories/device_trash.repository.dart';
import 'package:immich_mobile/repositories/permission.repository.dart';
import 'package:logging/logging.dart';

final _log = Logger('Trash');

/// Whether the device has a trash Immich can show: Android 11 and later (Photos does not let apps read its Recently
/// Deleted album; Android 10 has no trash)
final deviceTrashSupportedProvider = FutureProvider<bool>((ref) async {
  if (!CurrentPlatform.isAndroid) {
    return false;
  }
  return await ref.watch(permissionRepositoryProvider).getAndroidSdkVersion() >= 30;
});

/// What is in the device's trash
final deviceTrashProvider = AsyncNotifierProvider.autoDispose<DeviceTrashNotifier, List<DeviceTrashEntry>>(
  DeviceTrashNotifier.new,
);

class DeviceTrashNotifier extends AutoDisposeAsyncNotifier<List<DeviceTrashEntry>> {
  @override
  Future<List<DeviceTrashEntry>> build() => ref.read(deviceTrashRepositoryProvider).getAll();

  /// Reads the trash again (other apps change it too), keeping what is shown meanwhile
  Future<void> refresh() async {
    try {
      state = AsyncData(await ref.read(deviceTrashRepositoryProvider).getAll());
    } catch (error, stack) {
      state = AsyncError(error, stack);
    }
  }

  /// Restores [ids], [batchSize] at a time (each a request of the system, which may ask the user to allow it),
  /// telling [onProgress] how many are restored after each: stops when the user does not allow one. Returns those
  /// restored; the device's sync then shows them again in the timeline
  Future<List<String>> restore(
    List<String> ids, {
    required int batchSize,
    void Function(int restored)? onProgress,
  }) async {
    final restored = await _inBatches(ids, ref.read(deviceTrashRepositoryProvider).restore, batchSize, onProgress);
    if (restored.isNotEmpty) {
      unawaited(ref.read(backgroundSyncProvider).syncLocal());
    }
    return restored;
  }

  /// Deletes [ids] for good, as [restore] restores them
  Future<List<String>> delete(List<String> ids, {required int batchSize, void Function(int deleted)? onProgress}) =>
      _inBatches(ids, ref.read(deviceTrashRepositoryProvider).delete, batchSize, onProgress);

  Future<List<String>> _inBatches(
    List<String> ids,
    Future<List<String>> Function(List<String> batch) change,
    int batchSize,
    void Function(int done)? onProgress,
  ) async {
    final done = <String>[];
    try {
      for (var index = 0; index < ids.length; index += batchSize) {
        final changed = await change(ids.sublist(index, math.min(index + batchSize, ids.length)));
        if (changed.isEmpty) {
          // the user did not allow it
          break;
        }
        done.addAll(changed);
        onProgress?.call(done.length);
      }
    } finally {
      await refresh();
    }
    return done;
  }
}

/// The trash as one, as of Google Photos and Apple Photos: the server's trash ([server]) and the device's ([device]).
/// A photo in both (trashed in Immich once backed up) is one item: the server's, with the device's copy in the trash
/// as its local one, so that restoring or deleting it does so to both. They are told apart by checksum, which the
/// device's trash knows of what Immich hashed before it went there. Most recently taken first
List<BaseAsset> mergeTrash(List<BaseAsset> server, List<DeviceTrashEntry> device) {
  final deviceByChecksum = <String, LocalAsset>{for (final entry in device) ?entry.asset.checksum: entry.asset};
  final matched = <String>{};
  final merged = <BaseAsset>[];
  for (final asset in server) {
    final local = asset.checksum == null ? null : deviceByChecksum[asset.checksum];
    if (asset is RemoteAsset && local != null && matched.add(local.id)) {
      merged.add(asset.copyWith(localId: local.id));
    } else {
      merged.add(asset);
    }
  }
  for (final entry in device) {
    if (!matched.contains(entry.asset.id)) {
      merged.add(entry.asset);
    }
  }
  merged.sort((a, b) => b.createdAt.compareTo(a.createdAt));
  return merged;
}

/// The ids of [ownerId]'s assets in the server's trash that are offline ([SearchApiRepository.offlineInTrash]), as far
/// as the server tells: none where it cannot (they are then left to the server, which keeps them as before)
Future<Set<String>> offlineInServerTrash(SearchApiRepository api, String ownerId) async {
  try {
    return await api.offlineInTrash(ownerId).timeout(const Duration(seconds: 10));
  } catch (error, stack) {
    _log.warning('Could not tell the offline assets of the trash', error, stack);
    return const {};
  }
}

/// The copies in the device's trash ([entries]) of what the trash as one shows
class DeviceTrashIndex {
  DeviceTrashIndex(Iterable<DeviceTrashEntry> entries)
    : _byId = {for (final entry in entries) entry.asset.id: entry},
      _byChecksum = {for (final entry in entries) ?entry.asset.checksum: entry};

  final Map<String, DeviceTrashEntry> _byId;
  final Map<String, DeviceTrashEntry> _byChecksum;

  /// The copy of [asset] in the device's trash: its local one, or (for a server's asset, [byChecksum]) the one of the
  /// same checksum, as the viewer reloads what it shows from the database, which knows nothing of the device's trash
  DeviceTrashEntry? copyOf(BaseAsset asset, {bool byChecksum = true}) {
    final local = _byId[asset.localId];
    if (local != null || !byChecksum || asset is! RemoteAsset) {
      return local;
    }
    return _byChecksum[asset.checksum];
  }
}

/// The content URI to play [asset] from (a video, or a motion photo's video) when the trash shows it ([origin]) and
/// it has a copy in the device's trash ([entries]): only the app that trashed it can open its file by path, and the
/// media library does not list it. Played from there also when the server has a copy, as are the device's videos
/// (unless the device's copy is not known as the motion photo it is). Null elsewhere, and on iOS
String? deviceTrashPlaybackUri(
  BaseAsset asset, {
  required TimelineOrigin origin,
  required List<DeviceTrashEntry>? entries,
  @visibleForTesting bool? android,
}) {
  if (!(android ?? CurrentPlatform.isAndroid) || origin != TimelineOrigin.trash || entries == null) {
    return null;
  }
  final copy = DeviceTrashIndex(entries).copyOf(asset);
  if (copy == null || (asset.isMotionPhoto && !copy.asset.isMotionPhoto)) {
    return null;
  }
  return copy.uri;
}

/// The buckets of [assets] (most recently taken first): one per day or month they were taken on (as the device
/// tells the time), or one for all of them
List<Bucket> trashBuckets(List<BaseAsset> assets, GroupAssetsBy groupBy) {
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

/// The timeline of the trash as one ([mergeTrash]): the server's trash as its query tells it ([server]), the device's
/// as [updateDevice] tells it; shown once the server's is read
class TrashTimeline {
  TrashTimeline(TimelineQuery server, this._groupBy, List<DeviceTrashEntry> device) : _device = device {
    _serverSubscription = server.bucketSource().listen((buckets) async {
      final generation = ++_serverGeneration;
      final total = buckets.fold<int>(0, (sum, bucket) => sum + bucket.assetCount);
      final assets = total == 0 ? const <BaseAsset>[] : await server.assetSource(0, total);
      // (a later change of the server's trash is read already)
      if (generation == _serverGeneration) {
        _server = assets;
        _merge();
      }
    });
    service = TimelineService((
      assetSource: (index, count) async => _assets.sublist(index, math.min(index + count, _assets.length)),
      bucketSource: _watchBuckets,
      origin: TimelineOrigin.trash,
    ));
  }

  final GroupAssetsBy _groupBy;
  List<DeviceTrashEntry> _device;
  List<BaseAsset>? _server;
  int _serverGeneration = 0;
  StreamSubscription<List<Bucket>>? _serverSubscription;

  // (listened to more than once: by the service, and by the timeline's widgets)
  final _buckets = StreamController<List<Bucket>>.broadcast();
  List<Bucket>? _latest;
  List<BaseAsset> _assets = const [];
  late final TimelineService service;

  /// What the timeline shows now
  List<BaseAsset> get assets => _assets;

  void updateDevice(List<DeviceTrashEntry> entries) {
    _device = entries;
    _merge();
  }

  void _merge() {
    final server = _server;
    if (server == null) {
      return;
    }
    _assets = mergeTrash(server, _device);
    _latest = trashBuckets(_assets, _groupBy);
    _buckets.add(_latest!);
  }

  /// The buckets once shown, then as they change
  Stream<List<Bucket>> _watchBuckets() async* {
    if (_latest case final latest?) {
      yield latest;
    }
    yield* _buckets.stream;
  }

  Future<void> dispose() async {
    await _serverSubscription?.cancel();
    await service.dispose();
    await _buckets.close();
  }
}
