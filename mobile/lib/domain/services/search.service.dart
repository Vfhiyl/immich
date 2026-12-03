import 'package:immich_mobile/domain/models/search_result.model.dart';
import 'package:immich_mobile/extensions/asset_extensions.dart';
import 'package:immich_mobile/extensions/string_extensions.dart';
import 'package:immich_mobile/infrastructure/repositories/search_api.repository.dart';
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:logging/logging.dart';
import 'package:openapi/api.dart' show ApiException, SearchAllResponseDto, SearchMatch;

class SearchService {
  final _log = Logger("SearchService");
  final SearchApiRepository _searchApiRepository;

  /// The server has no search in every way (POST /search/all, of this build): one not updated with the app
  bool _noSearchAll = false;

  SearchService(this._searchApiRepository);

  Future<SearchResult?> search(SearchFilter filter, int page, {int? size}) async {
    try {
      if (filter.all != null && filter.all!.isNotEmpty && !_noSearchAll) {
        final SearchAllResponseDto? response;
        try {
          response = await _searchApiRepository.searchAll(filter, page);
        } on ApiException catch (error) {
          if (error.code != 404) {
            rethrow;
          }
          // a server without it (not updated yet): its smart search, or its search of file names without one
          _log.info("The server has no search in every way, searching by context");
          _noSearchAll = true;
          return await search(filter, page, size: size);
        }
        if (response == null || response.assets.items.isEmpty) {
          return null;
        }
        return SearchResult(
          assets: response.assets.items.map((e) => e.toDto()).toList(),
          nextPage: response.assets.nextPage?.toInt(),
          sections: response.sections
              .map(
                (section) =>
                    (section.match == SearchMatch.text ? SearchSection.text : SearchSection.visual, section.count),
              )
              .toList(),
        );
      }

      final searched = _noSearchAll && filter.all != null && filter.all!.isNotEmpty
          ? filter.copyWith(all: '', context: filter.all)
          : filter;
      final response = size == null
          ? await _searchApiRepository.search(searched, page)
          : await _searchApiRepository.search(searched, page, size: size);

      if (response == null || response.assets.items.isEmpty) {
        return null;
      }

      return SearchResult(
        assets: response.assets.items.map((e) => e.toDto()).toList(),
        nextPage: response.assets.nextPage?.toInt(),
      );
    } catch (error, stackTrace) {
      _log.severe("Failed to search for assets", error, stackTrace);
    }
    return null;
  }
}
