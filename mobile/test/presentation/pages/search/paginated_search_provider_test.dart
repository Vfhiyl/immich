import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/models/search_result.model.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/search.service.dart';
import 'package:immich_mobile/infrastructure/repositories/remote_asset.repository.dart';
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:immich_mobile/presentation/pages/search/paginated_search.provider.dart';
import 'package:mocktail/mocktail.dart';

import '../../../test_utils.dart';

class _MockSearchService extends Mock implements SearchService {}

class _MockRemoteAssetRepository extends Mock implements RemoteAssetRepository {}

void main() {
  late _MockSearchService searchService;
  late _MockRemoteAssetRepository remoteAssetRepository;
  late PaginatedSearchNotifier sut;
  const filter = SearchFilter(
    all: 'kite',
    people: {},
    location: SearchLocationFilter(),
    camera: SearchCameraFilter(),
    date: SearchDateFilter(),
    display: SearchDisplayFilters(isNotInAlbum: false, isArchive: false, isFavorite: false),
    rating: SearchRatingFilter(),
    mediaType: AssetType.other,
  );
  final assets = List.generate(5, (index) => TestUtils.createRemoteAsset(id: 'asset-$index'));

  setUpAll(() {
    registerFallbackValue(filter);
    registerFallbackValue(AssetVisibility.timeline);
  });

  setUp(() {
    searchService = _MockSearchService();
    remoteAssetRepository = _MockRemoteAssetRepository();
    when(() => remoteAssetRepository.watchDeletedAssetIds(any(), any())).thenAnswer((_) => Stream.value(const {}));
    sut = PaginatedSearchNotifier(searchService, remoteAssetRepository);
  });

  tearDown(() => sut.dispose());

  test('puts the assets of a search in every way in their sections, across pages', () async {
    when(() => searchService.search(any(), 1)).thenAnswer(
      (_) async => SearchResult(assets: assets.sublist(0, 3), nextPage: 2, sections: const [(SearchSection.text, 3)]),
    );
    when(() => searchService.search(any(), 2)).thenAnswer(
      (_) async =>
          SearchResult(assets: assets.sublist(3), sections: const [(SearchSection.text, 1), (SearchSection.visual, 1)]),
    );

    final buckets = sut.buckets.where((buckets) => buckets.fold(0, (sum, b) => sum + b.assetCount) == 5).first;
    await sut.search(filter);
    await Future<void>.delayed(Duration.zero);
    await sut.search(filter);

    expect(await buckets, const [
      SectionBucket(section: SearchSection.text, assetCount: 4),
      SectionBucket(section: SearchSection.visual, assetCount: 1),
    ]);
    expect(sut.currentBuckets, hasLength(2));
    expect(sut.state.nextPage, isNull);
  });

  test('keeps one bucket for the other searches, and drops deleted assets from their section', () async {
    when(() => searchService.search(any(), 1)).thenAnswer(
      (_) async => SearchResult(assets: assets, sections: const [(SearchSection.text, 2), (SearchSection.visual, 3)]),
    );
    when(
      () => remoteAssetRepository.watchDeletedAssetIds(any(), any()),
    ).thenAnswer((_) => Stream.value({'asset-0', 'asset-1'}));

    await sut.search(filter);
    await Future<void>.delayed(Duration.zero);

    expect(sut.currentBuckets, const [SectionBucket(section: SearchSection.visual, assetCount: 3)]);
    expect(sut.state.assets.map((asset) => asset.name), hasLength(3));

    sut.clear();
    when(() => searchService.search(any(), 1)).thenAnswer((_) async => SearchResult(assets: assets.sublist(0, 2)));
    when(() => remoteAssetRepository.watchDeletedAssetIds(any(), any())).thenAnswer((_) => Stream.value(const {}));
    await sut.search(filter);
    await Future<void>.delayed(Duration.zero);

    expect(sut.currentBuckets, const [Bucket(assetCount: 2)]);
  });
}
