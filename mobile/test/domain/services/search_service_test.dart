import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/domain/services/search.service.dart';
import 'package:immich_mobile/infrastructure/repositories/search_api.repository.dart';
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:mocktail/mocktail.dart';
import 'package:openapi/api.dart' hide SearchFilter;

class _MockSearchApiRepository extends Mock implements SearchApiRepository {}

SearchResponseDto _empty() => SearchResponseDto(
  albums: SearchAlbumResponseDto(count: 0, facets: [], items: [], total: 0),
  assets: SearchAssetResponseDto(count: 0, facets: [], items: [], total: 0, nextPage: null, nextCursor: null),
);

void main() {
  late _MockSearchApiRepository repository;
  late SearchService sut;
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

  setUpAll(() => registerFallbackValue(filter));

  setUp(() {
    repository = _MockSearchApiRepository();
    sut = SearchService(repository);
  });

  test('searches by context on a server without the search in every way, and does not ask it again', () async {
    when(() => repository.searchAll(any(), any())).thenThrow(ApiException(404, 'Cannot POST /api/search/all'));
    when(() => repository.search(any(), any())).thenAnswer((_) async => _empty());

    await sut.search(filter, 1);
    await sut.search(filter, 2);

    verify(() => repository.searchAll(any(), 1)).called(1);
    final searched = verify(() => repository.search(captureAny(), any())).captured.cast<SearchFilter>();
    expect(searched.map((filter) => (filter.all, filter.context)), [('', 'kite'), ('', 'kite')]);
  });

  test('does not fall back on other errors', () async {
    when(() => repository.searchAll(any(), any())).thenThrow(ApiException(500, 'boom'));

    expect(await sut.search(filter, 1), isNull);
    verifyNever(() => repository.search(any(), any()));
  });
}
