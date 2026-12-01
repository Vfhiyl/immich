import 'package:freezed_annotation/freezed_annotation.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';

part 'search_result.model.freezed.dart';

/// How the photos of a section of a search in every way match its text
enum SearchSection {
  /// the text is in the photo (OCR), its file name or description
  text,

  /// the photo shows what the text describes (smart search)
  visual,
}

@Freezed(toStringOverride: false)
abstract class SearchResult with _$SearchResult {
  const SearchResult._();

  /// `sections`: those of the assets in their order, with how many of them each has (none: not in sections)
  const factory SearchResult({
    required List<BaseAsset> assets,
    int? nextPage,
    @Default([]) List<(SearchSection, int)> sections,
  }) = _SearchResult;

  // Explicitly don't log results, only attributes
  @override
  String toString() => 'SearchResult(assets: ${assets.length}, nextPage: $nextPage)';
}
