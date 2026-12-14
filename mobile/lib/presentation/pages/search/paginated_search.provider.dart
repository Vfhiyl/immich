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

  /// less relevant assets follow these, to be asked for (PaginatedSearchNotifier.showLessRelevant)
  final bool hasLessRelevant;

  const SearchState({this.assets = const [], this.nextPage = 1, this.isLoading = false, this.hasLessRelevant = false});
}

final paginatedSearchProvider = StateNotifierProvider<PaginatedSearchNotifier, SearchState>(
  (ref) => PaginatedSearchNotifier(ref.watch(searchServiceProvider), ref.watch(driftProvider).remoteAssetRepository),
);

/// The photos of a category (see CategoryPage), a page of [categoryPageSize] at a time, by day
final categoryAssetsProvider = StateNotifierProvider.autoDispose.family<PaginatedSearchNotifier, SearchState, String>(
  (ref, category) => PaginatedSearchNotifier(
    ref.watch(searchServiceProvider),
    ref.watch(driftProvider).remoteAssetRepository,
    pageSize: categoryPageSize,
    byDay: true,
  ),
);

/// The photos of a category loaded at once: a few screens of them, quick to show the first
const categoryPageSize = 250;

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
  // a search in every way: whether its less relevant assets are asked for, whether there are any to ask for (told on
  // its last page), that page and how many of its assets are shown (asked again with them, after those)
  bool _lessRelevant = false;
  bool _hasLessRelevant = false;
  int _lastPage = 1;
  int _lastShown = 0;

  /// assets of a page (the server's default if null)
  final int? pageSize;

  /// buckets of the days of the assets (in their order, the newest first), as a timeline, rather than one or sections
  final bool byDay;

  PaginatedSearchNotifier(this._searchService, this._remoteAssetRepository, {this.pageSize, this.byDay = false})
    : super(const SearchState());

  /// The assets found, without those deleted since
  List<BaseAsset> get assets => state.assets;

  /// The buckets of the assets: one, or one for each section of a search in every way
  Stream<List<Bucket>> get buckets => _bucketsController.stream;
  List<Bucket> get currentBuckets => _buckets;

  Future<void> search(SearchFilter filter) async {
    if (state.nextPage == null || state.isLoading) {
      return;
    }

    final page = state.nextPage!;
    state = SearchState(assets: state.assets, nextPage: page, isLoading: true, hasLessRelevant: state.hasLessRelevant);

    final result = await _searchService.search(filter, page, size: pageSize, lessRelevant: _lessRelevant);

    if (!mounted) {
      return;
    }

    if (result == null) {
      state = SearchState(assets: state.assets, nextPage: page, hasLessRelevant: state.hasLessRelevant);
      return;
    }

    // (those of the page shown already: of the last page of those that match, before the less relevant)
    final skip = page == _lastPage ? _lastShown : 0;
    final sections = <SearchSection?>[
      if (result.sections.isEmpty) ...List.filled(result.assets.length, null),
      for (final (section, count) in result.sections) ...List.filled(count, section),
    ];
    _results = [..._results, ...result.assets.skip(skip)];
    _sections = [..._sections, ...sections.skip(skip)];
    _lastPage = page;
    _lastShown = result.assets.length;
    _hasLessRelevant = result.lessRelevant && !_lessRelevant;
    _nextPage = result.nextPage;
    _watchDeletedIds(filter.display.isArchive ? AssetVisibility.archive : AssetVisibility.timeline);
  }

  /// The less relevant assets of a search in every way, after those shown: from the last page again, with them
  Future<void> showLessRelevant(SearchFilter filter) async {
    if (state.isLoading || !_hasLessRelevant) {
      return;
    }
    _lessRelevant = true;
    _hasLessRelevant = false;
    _nextPage = _lastPage;
    state = SearchState(assets: state.assets, nextPage: _lastPage);
    await search(filter);
  }

  void clear() {
    unawaited(_deletedIdsSubscription?.cancel());
    _deletedIdsSubscription = null;
    _results = const [];
    _sections = const [];
    _nextPage = 1;
    _lessRelevant = false;
    _hasLessRelevant = false;
    _lastPage = 1;
    _lastShown = 0;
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

    DateTime? day;
    for (var index = 0; index < _results.length; index++) {
      final asset = _results[index];
      if (asset is RemoteAsset && deletedIds.contains(asset.id)) {
        continue;
      }
      if (byDay) {
        final local = asset.createdAt.toLocal();
        final date = DateTime(local.year, local.month, local.day);
        if (date != day) {
          if (count > 0) {
            buckets.add(TimeBucket(date: day!, assetCount: count));
          }
          day = date;
          count = 0;
        }
        visible.add(asset);
        count++;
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
    if (byDay) {
      if (count > 0) {
        buckets.add(TimeBucket(date: day!, assetCount: count));
      }
    } else {
      addBucket();
    }

    _buckets = buckets;
    state = SearchState(assets: visible, nextPage: _nextPage, hasLessRelevant: _hasLessRelevant);
    _bucketsController.add(buckets);
  }

  @override
  void dispose() {
    unawaited(_deletedIdsSubscription?.cancel());
    unawaited(_bucketsController.close());
    super.dispose();
  }
}
