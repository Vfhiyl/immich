import 'package:flutter/foundation.dart';
import 'package:freezed_annotation/freezed_annotation.dart';
import 'package:openapi/api.dart';

part 'server_disk_info.model.freezed.dart';

@freezed
abstract class ServerDiskInfo with _$ServerDiskInfo {
  const factory ServerDiskInfo({
    required String diskAvailable,
    required String diskSize,
    required String diskUse,
    required double diskUsagePercentage,

    /// The photos are kept on object storage, which has no fixed size: what a user stores is shown instead
    @Default(false) bool objectStorage,
  }) = _ServerDiskInfo;

  factory ServerDiskInfo.fromDto(ServerStorageResponseDto dto) => ServerDiskInfo(
    diskAvailable: dto.diskAvailable,
    diskSize: dto.diskSize,
    diskUse: dto.diskUse,
    diskUsagePercentage: dto.diskUsagePercentage,
    objectStorage: dto.objectStorage,
  );
}
