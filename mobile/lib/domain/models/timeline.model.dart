import 'package:immich_mobile/domain/models/search_result.model.dart';

enum GroupAssetsBy { day, month, auto, none }

enum HeaderType { none, month, day, monthAndDay }

enum SortAssetsBy { taken, uploaded }

class Bucket {
  final int assetCount;

  const Bucket({required this.assetCount});

  @override
  bool operator ==(covariant Bucket other) {
    return assetCount == other.assetCount;
  }

  @override
  int get hashCode => assetCount.hashCode;
}

/// The assets of a section of a search in every way, under its title
class SectionBucket extends Bucket {
  final SearchSection section;

  const SectionBucket({required this.section, required super.assetCount});

  @override
  bool operator ==(Object other) {
    return other is SectionBucket && assetCount == other.assetCount && section == other.section;
  }

  @override
  int get hashCode => super.hashCode ^ section.hashCode;
}

class TimeBucket extends Bucket {
  final DateTime date;

  const TimeBucket({required this.date, required super.assetCount});

  @override
  bool operator ==(covariant TimeBucket other) {
    return super == other && date == other.date;
  }

  @override
  int get hashCode => super.hashCode ^ date.hashCode;
}
