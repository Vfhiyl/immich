import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/infrastructure/repositories/search_api.repository.dart';
import 'package:mocktail/mocktail.dart';
import 'package:openapi/api.dart';

class _MockSearchApi extends Mock implements SearchApi {}

class _Asset extends Fake implements AssetResponseDto {
  _Asset(this.id, this.ownerId);

  @override
  final String id;

  @override
  final String ownerId;
}

SearchResponseDto _page(List<AssetResponseDto> items, String? nextCursor) => SearchResponseDto(
  albums: SearchAlbumResponseDto(count: 0, facets: [], items: [], total: 0),
  assets: SearchAssetResponseDto(
    count: items.length,
    facets: [],
    items: items,
    total: items.length,
    nextPage: null,
    nextCursor: nextCursor,
  ),
);

void main() {
  late _MockSearchApi api;
  late SearchApiRepository sut;
  final requests = <MetadataSearchDto>[];

  setUpAll(() => registerFallbackValue(MetadataSearchDto()));

  setUp(() {
    api = _MockSearchApi();
    sut = SearchApiRepository(api);
    requests.clear();
  });

  test(
    'the offline assets of the user\'s trash: asked by the filter alone, page after page, partners\' left out',
    () async {
      when(() => api.searchAssets(any())).thenAnswer((invocation) async {
        final dto = invocation.positionalArguments.first as MetadataSearchDto;
        requests.add(dto);
        return dto.cursor.orElse(null) == null
            ? _page([_Asset('a1', 'me'), _Asset('p1', 'partner')], 'next')
            : _page([_Asset('a2', 'me')], null);
      });

      expect(await sut.offlineInTrash('me'), {'a1', 'a2'});

      expect(requests, hasLength(2));
      // (as sent)
    final json = jsonDecode(jsonEncode(requests.first)) as Map<String, dynamic>;
      // (the server refuses the fields the filter replaces alongside it)
      expect(json.keys, unorderedEquals(['filter', 'size']));
      expect(json['filter'], {
        'isOffline': {'eq': true},
        'trashedAt': {'gte': DateTime.utc(1970).toIso8601String()},
      });
      expect(requests.last.toJson()['cursor'], 'next');
    },
  );
}
