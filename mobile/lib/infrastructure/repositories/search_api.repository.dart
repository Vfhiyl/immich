import 'package:immich_mobile/data/server/api_repository.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart' hide AssetVisibility;
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:immich_mobile/utils/option.dart';
import 'package:openapi/api.dart' as api show SearchFilter;
import 'package:openapi/api.dart' hide SearchFilter;

class SearchApiRepository extends ApiRepository {
  final SearchApi _api;

  const SearchApiRepository(this._api);

  /// The ids of [ownerId]'s assets in the server's trash that are offline: of an external library, their files no
  /// longer found by the server, which put them there and keeps them when the trash is restored or emptied (and back
  /// where they were once the files are found again). Searched with partners' assets too, whose are left out
  Future<Set<String>> offlineInTrash(String ownerId) async {
    final ids = <String>{};
    String? cursor;
    do {
      final response = await _api.searchAssets(
        MetadataSearchDto(
          filter: Optional.present(
            api.SearchFilter(
              isOffline: Optional.present(BoolFilter(eq: true)),
              // (in the trash: trashed at all)
              trashedAt: Optional.present(DateFilterNullable(gte: Optional.present(DateTime.utc(1970)))),
              or: const Optional.absent(),
            ),
          ),
          // (the filter excludes the fields it replaces)
          albumIds: const Optional.absent(),
          personIds: const Optional.absent(),
          tagIds: const Optional.absent(),
          size: const Optional.present(1000),
          cursor: cursor == null ? const Optional.absent() : Optional.present(cursor),
        ),
      );
      if (response == null) {
        break;
      }
      ids.addAll([
        for (final asset in response.assets.items)
          if (asset.ownerId == ownerId) asset.id,
      ]);
      cursor = response.assets.nextCursor;
    } while (cursor != null);
    return ids;
  }

  /// `size`: of a page of a search by metadata (1000 by default)
  Future<SearchResponseDto?> search(SearchFilter filter, int page, {int size = 1000}) {
    AssetTypeEnum? type;
    if (filter.mediaType.index == AssetType.image.index) {
      type = AssetTypeEnum.IMAGE;
    } else if (filter.mediaType.index == AssetType.video.index) {
      type = AssetTypeEnum.VIDEO;
    }

    final tagIds = filter.tags == null
        ? const Optional<List<String>>.absent()
        : Optional.present(filter.tags!.map((tag) => tag.id).toList());

    if ((filter.context != null && filter.context!.isNotEmpty) ||
        (filter.assetId != null && filter.assetId!.isNotEmpty)) {
      return _api.searchSmart(
        SmartSearchDto(
          query: filter.context == null ? const Optional.absent() : Optional.present(filter.context),
          queryAssetId: filter.assetId == null ? const Optional.absent() : Optional.present(filter.assetId),
          language: filter.language == null ? const Optional.absent() : Optional.present(filter.language),
          country: filter.location.country == null
              ? const Optional.absent()
              : Optional.present(filter.location.country),
          state: filter.location.state == null ? const Optional.absent() : Optional.present(filter.location.state),
          city: filter.location.city == null ? const Optional.absent() : Optional.present(filter.location.city),
          make: filter.camera.make == null ? const Optional.absent() : Optional.present(filter.camera.make),
          model: filter.camera.model == null ? const Optional.absent() : Optional.present(filter.camera.model),
          takenAfter: filter.date.takenAfter == null
              ? const Optional.absent()
              : Optional.present(filter.date.takenAfter),
          takenBefore: filter.date.takenBefore == null
              ? const Optional.absent()
              : Optional.present(filter.date.takenBefore),
          visibility: Optional.present(filter.display.isArchive ? AssetVisibility.archive : AssetVisibility.timeline),
          rating: filter.rating.rating.toOptional(),
          isFavorite: filter.display.isFavorite ? const Optional.present(true) : const Optional.absent(),
          isNotInAlbum: filter.display.isNotInAlbum ? const Optional.present(true) : const Optional.absent(),
          personIds: Optional.present(filter.people.map((e) => e.id).toList()),
          tagIds: tagIds,
          type: type == null ? const Optional.absent() : Optional.present(type),
          page: Optional.present(page),
          size: const Optional.present(100),
        ),
      );
    }

    return _api.searchAssets(
      MetadataSearchDto(
        originalFileName: filter.filename != null && filter.filename!.isNotEmpty
            ? Optional.present(filter.filename)
            : const Optional.absent(),
        country: filter.location.country == null ? const Optional.absent() : Optional.present(filter.location.country),
        description: filter.description != null && filter.description!.isNotEmpty
            ? Optional.present(filter.description)
            : const Optional.absent(),
        ocr: filter.ocr != null && filter.ocr!.isNotEmpty ? Optional.present(filter.ocr) : const Optional.absent(),
        category: filter.category != null && filter.category!.isNotEmpty
            ? Optional.present(filter.category)
            : const Optional.absent(),
        state: filter.location.state == null ? const Optional.absent() : Optional.present(filter.location.state),
        city: filter.location.city == null ? const Optional.absent() : Optional.present(filter.location.city),
        make: filter.camera.make == null ? const Optional.absent() : Optional.present(filter.camera.make),
        model: filter.camera.model == null ? const Optional.absent() : Optional.present(filter.camera.model),
        takenAfter: filter.date.takenAfter == null ? const Optional.absent() : Optional.present(filter.date.takenAfter),
        takenBefore: filter.date.takenBefore == null
            ? const Optional.absent()
            : Optional.present(filter.date.takenBefore),
        visibility: Optional.present(filter.display.isArchive ? AssetVisibility.archive : AssetVisibility.timeline),
        rating: filter.rating.rating.toOptional(),
        isFavorite: filter.display.isFavorite ? const Optional.present(true) : const Optional.absent(),
        isNotInAlbum: filter.display.isNotInAlbum ? const Optional.present(true) : const Optional.absent(),
        personIds: Optional.present(filter.people.map((e) => e.id).toList()),
        tagIds: tagIds,
        type: type == null ? const Optional.absent() : Optional.present(type),
        page: Optional.present(page),
        size: Optional.present(size),
      ),
    );
  }

  /// The assets with the text of `filter.all` in them, in their file name or description, then those it describes (if
  /// smart search is on), in sections; then, `lessRelevant`, those with only some of its words and the rest by smart
  /// search
  Future<SearchAllResponseDto?> searchAll(SearchFilter filter, int page, {bool lessRelevant = false}) {
    AssetTypeEnum? type;
    if (filter.mediaType.index == AssetType.image.index) {
      type = AssetTypeEnum.IMAGE;
    } else if (filter.mediaType.index == AssetType.video.index) {
      type = AssetTypeEnum.VIDEO;
    }

    return _api.searchAll(
      SearchAllDto(
        query: filter.all!,
        lessRelevant: lessRelevant ? const Optional.present(true) : const Optional.absent(),
        language: filter.language == null ? const Optional.absent() : Optional.present(filter.language),
        country: filter.location.country == null ? const Optional.absent() : Optional.present(filter.location.country),
        state: filter.location.state == null ? const Optional.absent() : Optional.present(filter.location.state),
        city: filter.location.city == null ? const Optional.absent() : Optional.present(filter.location.city),
        make: filter.camera.make == null ? const Optional.absent() : Optional.present(filter.camera.make),
        model: filter.camera.model == null ? const Optional.absent() : Optional.present(filter.camera.model),
        takenAfter: filter.date.takenAfter == null ? const Optional.absent() : Optional.present(filter.date.takenAfter),
        takenBefore: filter.date.takenBefore == null
            ? const Optional.absent()
            : Optional.present(filter.date.takenBefore),
        visibility: Optional.present(filter.display.isArchive ? AssetVisibility.archive : AssetVisibility.timeline),
        rating: filter.rating.rating.toOptional(),
        isFavorite: filter.display.isFavorite ? const Optional.present(true) : const Optional.absent(),
        isNotInAlbum: filter.display.isNotInAlbum ? const Optional.present(true) : const Optional.absent(),
        personIds: Optional.present(filter.people.map((e) => e.id).toList()),
        tagIds: filter.tags == null
            ? const Optional<List<String>>.absent()
            : Optional.present(filter.tags!.map((tag) => tag.id).toList()),
        type: type == null ? const Optional.absent() : Optional.present(type),
        page: Optional.present(page),
        size: const Optional.present(100),
      ),
    );
  }

  /// The categories of the user's photos, as the server lists them (only those with enough photos)
  Future<List<SearchCategoryResponseDto>?> getCategories() => _api.getCategories();

  Future<List<String>?> getSearchSuggestions(
    SearchSuggestionType type, {
    String? country,
    String? state,
    String? make,
    String? model,
  }) => _api.getSearchSuggestions(type, country: country, state: state, make: make, model: model);
}
