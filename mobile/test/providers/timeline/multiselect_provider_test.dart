import 'package:flutter_test/flutter_test.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/asset/base_asset.model.dart';
import 'package:immich_mobile/providers/timeline/multiselect.provider.dart';

import '../../unit/factories/local_asset_factory.dart';
import '../../unit/factories/remote_asset_factory.dart';

void main() {
  late ProviderContainer container;

  setUp(() => container = ProviderContainer());
  tearDown(() => container.dispose());

  MultiSelectNotifier notifier() => container.read(multiSelectProvider.notifier);
  MultiSelectState state() => container.read(multiSelectProvider);

  group('an asset is the same however much is known of it', () {
    test('a remote asset hashes alike once it has a local copy', () {
      final remote = RemoteAssetFactory.create();
      final downloaded = remote.copyWith(localId: 'local-1');

      expect(downloaded, remote);
      expect(downloaded.hashCode, remote.hashCode);
      expect({remote}.contains(downloaded), isTrue);
    });

    test('a local asset hashes alike once it has a copy on the server', () {
      final local = LocalAssetFactory.create();
      final uploaded = local.copyWith(remoteId: 'remote-1');

      expect(uploaded, local);
      expect(uploaded.hashCode, local.hashCode);
      expect({local}.contains(uploaded), isTrue);
    });
  });

  group('the selection', () {
    test('keeps a photo selected once it is downloaded, and deselects it on a tap', () {
      final remote = RemoteAssetFactory.create();
      notifier().toggleAssetSelection(remote);

      // the timeline loads it again, with the local copy the download made
      final downloaded = remote.copyWith(localId: 'local-1');
      expect(state().isSelected(downloaded), isTrue);

      notifier().toggleAssetSelection(downloaded);
      expect(state().selectedAssets, isEmpty);
    });

    test('keeps a photo selected once it is uploaded, as the timeline then shows it', () {
      final local = LocalAssetFactory.create();
      notifier().toggleAssetSelection(local);

      // the timeline shows the device photo and its copy on the server as one remote asset
      final merged = RemoteAssetFactory.create(localId: local.id);
      expect(state().isSelected(merged), isTrue);

      notifier().toggleAssetSelection(merged);
      expect(state().selectedAssets, isEmpty);
    });

    test('does not count a photo twice when it is selected again as it is now', () {
      final remote = RemoteAssetFactory.create();
      notifier().selectAsset(remote);
      notifier().selectAsset(remote.copyWith(localId: 'local-1'));

      expect(state().selectedAssets, hasLength(1));
    });

    test('keeps a photo as it is now, so that what is done with the selection sees where it is', () {
      final remote = RemoteAssetFactory.create();
      notifier().selectAsset(remote);
      final downloaded = remote.copyWith(localId: 'local-1');

      notifier().refreshAsset(downloaded);

      expect(state().selectedAssets.single, same(downloaded));
      expect(state().selectedAssets.single.isRemoteOnly, isFalse);
    });

    test('is not changed when a photo is loaded again as it was', () {
      final remote = RemoteAssetFactory.create();
      notifier().selectAsset(remote);
      final before = state();

      notifier().refreshAsset(remote.copyWith());

      expect(identical(state(), before), isTrue);
    });

    test('selects and deselects a day of photos that were downloaded meanwhile', () {
      final day = [RemoteAssetFactory.create(), RemoteAssetFactory.create()];
      notifier().toggleBucketSelectionByAssets(day);
      expect(state().selectedAssets, hasLength(2));

      final reloaded = <BaseAsset>[for (final (i, asset) in day.indexed) asset.copyWith(localId: 'local-$i')];
      expect(reloaded.every(state().isSelected), isTrue);

      notifier().toggleBucketSelectionByAssets(reloaded);
      expect(state().selectedAssets, isEmpty);
    });
  });
}
