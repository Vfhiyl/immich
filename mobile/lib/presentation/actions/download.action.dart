import 'dart:async';

import 'package:flutter/material.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/constants/enums.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/presentation/actions/action.dart';
import 'package:immich_mobile/providers/infrastructure/toast.provider.dart';
import 'package:immich_mobile/repositories/download.repository.dart';
import 'package:immich_mobile/utils/error_handler.dart';

final _stateProvider = Provider.family.autoDispose<List<RemoteAsset>?, ActionSource>((ref, source) {
  final assets = ref.watch(assetsActionProvider(source));
  final remote = assets.remote().toList(growable: false);
  return remote.isEmpty ? null : remote;
}, dependencies: [assetsActionProvider]);

class DownloadAction extends AssetActionBuilder {
  const DownloadAction({required super.source});

  @override
  ActionItem? create(BuildContext context, WidgetRef ref) {
    final assets = ref.watch(_stateProvider(source));
    if (assets == null) {
      return null;
    }

    return .new(icon: Icons.download, label: context.t.download, onAction: () => _download(context, ref, assets));
  }

  Future<void> _download(BuildContext context, WidgetRef ref, List<RemoteAsset> assets) async {
    final downloads = ref.read(downloadRepositoryProvider);
    final toastService = ref.read(toastServiceProvider);
    // those on the device already are not downloaded again; told, rather than nothing happening
    final toDownload = assets.where((asset) => asset.isRemoteOnly).toList(growable: false);
    final skipped = assets.length - toDownload.length;
    final skippedMessage = context.t.download_skipped_on_device(count: skipped);

    try {
      if (skipped > 0) {
        await toastService.success(skippedMessage);
      }
      if (toDownload.isEmpty) {
        return;
      }
      // the device's photos are synced, and each download linked to its asset, as it is saved (DownloadService)
      await downloads.downloadAllAssets(toDownload);
    } catch (error, stack) {
      handleError(error, stack: stack, description: "Failed to download the assets");
    }
  }
}
