import 'dart:async';

import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/search_result.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/search.service.dart';
import 'package:immich_mobile/infrastructure/repositories/remote_asset.repository.dart';
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:immich_mobile/providers/infrastructure/db.provider.dart';
import 'package:immich_mobile/providers/infrastructure/search.provider.dart';

final searchPreFilterProvider = NotifierProvider<SearchFilterProvider, SearchFilter?>(SearchFilterProvider.new);

class SearchFilterProvider extends Notifier<SearchFilter?> {
  @override
  SearchFilter? build() {
    return null;
  }

  void setFilter(SearchFilter? filter) {
    state = filter;
  }

  void clear() {
    state = null;
  }
}

class SearchState {
  final List<BaseAsset> assets;
  final int? nextPage;
  final bool isLoading;

  const SearchState({this.assets = const [], this.nextPage = 1, this.isLoading = false});
}

final paginatedSearchProvider = StateNotifierProvider<PaginatedSearchNotifier, SearchState>(
  (ref) => PaginatedSearchNotifier(ref.watch(searchServiceProvider), ref.watch(driftProvider).remoteAssetRepository),
);

class PaginatedSearchNotifier extends StateNotifier<SearchState> {
  final SearchService _searchService;
  final RemoteAssetRepository _remoteAssetRepository;
  final _bucketsController = StreamController<List<Bucket>>.broadcast();

  StreamSubscription<Set<String>>? _deletedIdsSubscription;
  List<BaseAsset> _results = const [];
  // the section of each result, if in sections (a search in every way)
  List<SearchSection?> _sections = const [];
  List<Bucket> _buckets = const [];
  int? _nextPage = 1;

  PaginatedSearchNotifier(this._searchService, this._remoteAssetRepository) : super(const SearchState());

  /// The buckets of the assets: one, or one for each section of a search in every way
  Stream<List<Bucket>> get buckets => _bucketsController.stream;
  List<Bucket> get currentBuckets => _buckets;

  Future<void> search(SearchFilter filter) async {
    if (state.nextPage == null || state.isLoading) {
      return;
    }

    state = SearchState(assets: state.assets, nextPage: state.nextPage, isLoading: true);

    final result = await _searchService.search(filter, state.nextPage!);

    if (!mounted) {
      return;
    }

    if (result == null) {
      state = SearchState(assets: state.assets, nextPage: state.nextPage);
      return;
    }

    _results = [..._results, ...result.assets];
    _sections = [
      ..._sections,
      if (result.sections.isEmpty) ...List.filled(result.assets.length, null),
      for (final (section, count) in result.sections) ...List.filled(count, section),
    ];
    _nextPage = result.nextPage;
    _watchDeletedIds(filter.display.isArchive ? AssetVisibility.archive : AssetVisibility.timeline);
  }

  void clear() {
    unawaited(_deletedIdsSubscription?.cancel());
    _deletedIdsSubscription = null;
    _results = const [];
    _sections = const [];
    _nextPage = 1;
    _emit(const {});
  }

  void _watchDeletedIds(AssetVisibility visibility) {
    unawaited(_deletedIdsSubscription?.cancel());

    final ids = _results.whereType<RemoteAsset>().map((asset) => asset.id);
    _deletedIdsSubscription = _remoteAssetRepository.watchDeletedAssetIds(ids, visibility).listen(_emit);
  }

  void _emit(Set<String> deletedIds) {
    final visible = <BaseAsset>[];
    final buckets = <Bucket>[];
    SearchSection? current;
    var count = 0;
    void addBucket() {
      if (count > 0) {
        buckets.add(current == null ? Bucket(assetCount: count) : SectionBucket(section: current, assetCount: count));
      }
    }

    for (var index = 0; index < _results.length; index++) {
      final asset = _results[index];
      if (asset is RemoteAsset && deletedIds.contains(asset.id)) {
        continue;
      }
      final section = index < _sections.length ? _sections[index] : null;
      if (section != current) {
        addBucket();
        current = section;
        count = 0;
      }
      visible.add(asset);
      count++;
    }
    addBucket();

    _buckets = buckets;
    state = SearchState(assets: visible, nextPage: _nextPage);
    _bucketsController.add(buckets);
  }

  @override
  void dispose() {
    unawaited(_deletedIdsSubscription?.cancel());
    unawaited(_bucketsController.close());
    super.dispose();
  }
}
