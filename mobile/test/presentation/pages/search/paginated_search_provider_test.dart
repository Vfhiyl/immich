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

  test('asks for the less relevant assets after those that match, from the last page, once', () async {
    when(() => searchService.search(any(), 1)).thenAnswer(
      (_) async =>
          SearchResult(assets: assets.sublist(0, 2), sections: const [(SearchSection.text, 2)], lessRelevant: true),
    );
    // (the same page with the less relevant ones: those shown first)
    when(() => searchService.search(any(), 1, lessRelevant: true)).thenAnswer(
      (_) async => SearchResult(
        assets: assets.sublist(0, 4),
        nextPage: 2,
        sections: const [(SearchSection.text, 2), (SearchSection.partialText, 1), (SearchSection.lessVisual, 1)],
      ),
    );

    await sut.search(filter);
    await Future<void>.delayed(Duration.zero);
    expect(sut.state.nextPage, isNull);
    expect(sut.state.hasLessRelevant, isTrue);

    await sut.showLessRelevant(filter);
    await Future<void>.delayed(Duration.zero);

    expect(sut.state.assets.map((asset) => (asset as RemoteAsset).id), ['asset-0', 'asset-1', 'asset-2', 'asset-3']);
    expect(sut.currentBuckets, const [
      SectionBucket(section: SearchSection.text, assetCount: 2),
      SectionBucket(section: SearchSection.partialText, assetCount: 1),
      SectionBucket(section: SearchSection.lessVisual, assetCount: 1),
    ]);
    expect(sut.state.hasLessRelevant, isFalse);
    expect(sut.state.nextPage, 2);

    // a new search does not ask for them
    sut.clear();
    await sut.search(filter);
    verify(() => searchService.search(any(), 1)).called(2);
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

  test('loads a category a page of its size at a time, in buckets of its days', () async {
    final byDay = PaginatedSearchNotifier(searchService, remoteAssetRepository, pageSize: 250, byDay: true);
    addTearDown(byDay.dispose);
    final day = DateTime(2024, 5, 1, 12);
    final photos = [
      for (final (index, days) in [0, 0, 1, 3, 3, 3].indexed)
        TestUtils.createRemoteAsset(id: 'photo-$index').copyWith(createdAt: day.subtract(Duration(days: days))),
    ];
    when(
      () => searchService.search(any(), 1, size: 250),
    ).thenAnswer((_) async => SearchResult(assets: photos.sublist(0, 3), nextPage: 2));
    when(
      () => searchService.search(any(), 2, size: 250),
    ).thenAnswer((_) async => SearchResult(assets: photos.sublist(3)));

    // (a page is shown once the photos deleted since are known)
    await byDay.search(filter);
    await Future<void>.delayed(Duration.zero);
    await byDay.search(filter);
    await Future<void>.delayed(Duration.zero);

    DateTime local(int days) {
      final date = day.subtract(Duration(days: days)).toLocal();
      return DateTime(date.year, date.month, date.day);
    }

    expect(byDay.currentBuckets, [
      TimeBucket(date: local(0), assetCount: 2),
      TimeBucket(date: local(1), assetCount: 1),
      TimeBucket(date: local(3), assetCount: 3),
    ]);
    expect(byDay.assets, hasLength(6));
    expect(byDay.state.nextPage, isNull);
  });
}
