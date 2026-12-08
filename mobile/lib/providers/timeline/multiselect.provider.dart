// ignore_for_file: use-ref-and-state-synchronously

import 'package:collection/collection.dart';
import 'package:freezed_annotation/freezed_annotation.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';

part 'multiselect.provider.freezed.dart';

final multiSelectProvider = NotifierProvider<MultiSelectNotifier, MultiSelectState>(
  MultiSelectNotifier.new,
  dependencies: [timelineServiceProvider],
);

@freezed
abstract class MultiSelectState with _$MultiSelectState {
  const MultiSelectState._();

  const factory MultiSelectState({
    required Set<BaseAsset> selectedAssets,
    required Set<BaseAsset> lockedSelectionAssets,
    @Default(false) bool forceEnable,
  }) = _MultiSelectState;

  bool get isEnabled => selectedAssets.isNotEmpty;

  /// The selected asset that is [asset]: the same, or one that refers to the same photo as it was when selected, before
  /// a download gave it a local copy, an upload a copy on the server, or the timeline loaded it again with them
  BaseAsset? selectedMatch(BaseAsset asset) {
    final same = selectedAssets.lookup(asset);
    if (same != null) {
      return same;
    }
    final index = _SelectionIndex.of(selectedAssets);
    final remoteId = asset.remoteId;
    final localId = asset.localId;
    return [
      if (remoteId != null) ...?index.byRemoteId[remoteId],
      if (localId != null) ...?index.byLocalId[localId],
    ].firstWhereOrNull(asset.refersToSameAsset);
  }

  bool isSelected(BaseAsset asset) => selectedMatch(asset) != null;

  /// Cloud only
  bool get hasRemote =>
      selectedAssets.any((asset) => asset.storage == AssetState.remote || asset.storage == AssetState.merged);

  // ignore: unused-code
  bool get hasMerged => selectedAssets.any((asset) => asset.storage == AssetState.merged);
  // ignore: unused-code
  bool get onlyLocal => selectedAssets.any((asset) => asset.storage == AssetState.local);
  // ignore: unused-code
  bool get onlyRemote => selectedAssets.any((asset) => asset.storage == AssetState.remote);
}

class MultiSelectNotifier extends Notifier<MultiSelectState> {
  MultiSelectNotifier([this._defaultState]);
  final MultiSelectState? _defaultState;

  TimelineService get _timelineService => ref.read(timelineServiceProvider);

  @override
  MultiSelectState build() {
    return _defaultState ?? const MultiSelectState(selectedAssets: {}, lockedSelectionAssets: {}, forceEnable: false);
  }

  void selectAsset(BaseAsset asset) {
    if (state.isSelected(asset)) {
      return;
    }

    state = state.copyWith(selectedAssets: {...state.selectedAssets, asset});
  }

  void deselectAsset(BaseAsset asset) {
    final selected = state.selectedMatch(asset);
    if (selected == null) {
      return;
    }

    state = state.copyWith(selectedAssets: state.selectedAssets.where((a) => !identical(a, selected)).toSet());
  }

  /// Keeps the selected asset that is [asset] as it is now, when it has gained or lost a local copy or a copy on the
  /// server since it was selected: what is done with the selection (e.g. download it) sees where it is
  void refreshAsset(BaseAsset asset) {
    final selected = state.selectedMatch(asset);
    if (selected == null || !_isStale(selected, asset)) {
      return;
    }

    state = state.copyWith(selectedAssets: {for (final a in state.selectedAssets) identical(a, selected) ? asset : a});
  }

  static bool _isStale(BaseAsset selected, BaseAsset current) =>
      selected.runtimeType != current.runtimeType ||
      selected.storage != current.storage ||
      selected.localId != current.localId ||
      selected.remoteId != current.remoteId;

  void toggleAssetSelection(BaseAsset asset) {
    if (state.isSelected(asset)) {
      deselectAsset(asset);
    } else {
      selectAsset(asset);
    }
  }

  void reset() {
    state = const MultiSelectState(selectedAssets: {}, lockedSelectionAssets: {}, forceEnable: false);
  }

  Future<void> toggleBucketSelection(int offset, int bucketCount) async {
    final assets = await _timelineService.loadAssets(offset, bucketCount);
    toggleBucketSelectionByAssets(assets);
  }

  void toggleBucketSelectionByAssets(List<BaseAsset> bucketAssets) {
    if (bucketAssets.isEmpty) {
      return;
    }

    // Check if all assets in this bucket are currently selected
    final allSelected = bucketAssets.every(state.isSelected);

    final Set<BaseAsset> selectedAssets;
    if (allSelected) {
      // If all assets in this bucket are selected, deselect them (as they were selected)
      final deselected = Set<BaseAsset>.identity()..addAll(bucketAssets.map(state.selectedMatch).nonNulls);
      selectedAssets = state.selectedAssets.where((a) => !deselected.contains(a)).toSet();
    } else {
      // If not all assets in this bucket are selected, select them all
      selectedAssets = {...state.selectedAssets, ...bucketAssets.where((asset) => !state.isSelected(asset))};
    }

    state = state.copyWith(selectedAssets: selectedAssets);
  }
}

/// The selected assets by their remote and local ids, made once for each selection (a selection is not changed: each
/// change makes a new one), for the lookups of every thumbnail shown
class _SelectionIndex {
  _SelectionIndex(Set<BaseAsset> assets) {
    for (final asset in assets) {
      final remoteId = asset.remoteId;
      final localId = asset.localId;
      if (remoteId != null) {
        byRemoteId.putIfAbsent(remoteId, () => []).add(asset);
      }
      if (localId != null) {
        byLocalId.putIfAbsent(localId, () => []).add(asset);
      }
    }
  }

  static final _indexes = Expando<_SelectionIndex>();

  static _SelectionIndex of(Set<BaseAsset> assets) => _indexes[assets] ??= _SelectionIndex(assets);

  final byRemoteId = <String, List<BaseAsset>>{};
  final byLocalId = <String, List<BaseAsset>>{};
}
