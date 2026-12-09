import 'package:flutter_test/flutter_test.dart';
import 'package:immich_mobile/extensions/platform_extensions.dart';
import 'package:immich_mobile/services/cleanup.service.dart';
import 'package:mocktail/mocktail.dart';

import '../infrastructure/repository.mock.dart';
import '../repository.mocks.dart';

void main() {
  late CleanupService sut;

  late MockLocalAssetRepository localAssetRepository;
  late MockAssetMediaRepository assetMediaRepository;

  setUp(() {
    localAssetRepository = MockLocalAssetRepository();
    assetMediaRepository = MockAssetMediaRepository();
    sut = CleanupService(localAssetRepository, assetMediaRepository);
  });

  group('CleanupService.deleteLocalAssets', () {
    test('returns 0 and does nothing for empty input', () async {
      final result = await sut.deleteLocalAssets([]);

      expect(result, 0);
      verifyNever(() => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash')));
      verifyNever(() => localAssetRepository.deleteAssets(any()));
    });

    test('deletes in a single batch when under limit', () async {
      final ids = List.generate(999, (i) => 'asset-$i');

      when(() => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash'))).thenAnswer((invocation) async {
        return (invocation.positionalArguments.first as List<String>).toList();
      });
      when(() => localAssetRepository.deleteAssets(any())).thenAnswer((_) async {});

      final result = await sut.deleteLocalAssets(ids);

      expect(result, ids.length);
      verify(() => assetMediaRepository.deleteAll(ids, trash: true)).called(1);
      verify(() => localAssetRepository.deleteAssets(ids)).called(1);
    });

    test('deletes at once, not to the trash, when asked to delete permanently (freeing up space)', () async {
      final ids = ['asset-1', 'asset-2'];
      when(
        () => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash')),
      ).thenAnswer((invocation) async => (invocation.positionalArguments.first as List<String>).toList());
      when(() => localAssetRepository.deleteAssets(any())).thenAnswer((_) async {});

      expect(await sut.deleteLocalAssets(ids, permanently: true), 2);
      verify(() => assetMediaRepository.deleteAll(ids, trash: false)).called(1);
      verifyNever(() => assetMediaRepository.deleteAll(any(), trash: true));
    });

    test('deletes in platform-specific batches when over limit', () async {
      final batchSize = CurrentPlatform.isAndroid ? 2000 : 10000;
      final ids = List.generate(batchSize * 2 + 501, (i) => 'asset-$i');
      final capturedBatches = <List<String>>[];

      when(() => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash'))).thenAnswer((invocation) async {
        final batch = (invocation.positionalArguments.first as List<String>).toList();
        capturedBatches.add(batch);
        return batch;
      });
      when(() => localAssetRepository.deleteAssets(any())).thenAnswer((_) async {});

      final result = await sut.deleteLocalAssets(ids);

      expect(result, ids.length);
      expect(capturedBatches.length, 3);
      expect(capturedBatches[0].length, batchSize);
      expect(capturedBatches[1].length, batchSize);
      expect(capturedBatches[2].length, 501);
      expect(capturedBatches[0].first, 'asset-0');
      expect(capturedBatches[0].last, 'asset-${batchSize - 1}');
      expect(capturedBatches[1].first, 'asset-$batchSize');
      expect(capturedBatches[1].last, 'asset-${batchSize * 2 - 1}');
      expect(capturedBatches[2].first, 'asset-${batchSize * 2}');
      expect(capturedBatches[2].last, 'asset-${batchSize * 2 + 500}');
      verify(() => localAssetRepository.deleteAssets(any())).called(3);
    });
  });

  group('CleanupService.deleteLocalAssets in batches the caller sets', () {
    test('removes them in batches of the given size, telling how many are removed after each', () async {
      final ids = List.generate(1200, (i) => 'asset-$i');
      when(
        () => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash')),
      ).thenAnswer((invocation) async => (invocation.positionalArguments.first as List<String>).toList());
      when(() => localAssetRepository.deleteAssets(any())).thenAnswer((_) async {});
      final progress = <int>[];

      final result = await sut.deleteLocalAssets(ids, batchSize: 500, onProgress: progress.add);

      expect(result, 1200);
      expect(progress, [500, 1000, 1200]);
      verify(() => assetMediaRepository.deleteAll(any(), trash: true)).called(3);
    });

    test('stops when the user does not allow a batch (none of it removed)', () async {
      final ids = List.generate(5, (i) => 'asset-$i');
      var call = 0;
      when(() => assetMediaRepository.deleteAll(any(), trash: any(named: 'trash'))).thenAnswer((invocation) async {
        // the second batch is not allowed
        return call++ == 1 ? <String>[] : (invocation.positionalArguments.first as List<String>).toList();
      });
      when(() => localAssetRepository.deleteAssets(any())).thenAnswer((_) async {});
      final progress = <int>[];

      final result = await sut.deleteLocalAssets(ids, batchSize: 2, onProgress: progress.add);

      expect(result, 2);
      expect(progress, [2]);
      verify(() => assetMediaRepository.deleteAll(any(), trash: true)).called(2);
      verify(() => localAssetRepository.deleteAssets(any())).called(1);
    });
  });

  group('CleanupService.getDefaultKeepAlbumIds', () {
    test('keeps the albums of messaging apps, by the folders they save to on Android', () {
      final albums = [
        ('weixin', 'WeiXin'), // Pictures/WeiXin, WeChat
        ('wechat', 'WeChat'),
        ('weixin-zh', '微信'),
        ('qq', 'QQ'), // Pictures/QQ
        ('whatsapp', 'WhatsApp Images'), // Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images
        ('telegram', 'Telegram'), // Pictures/Telegram
        ('signal', 'Signal'), // Pictures/Signal
        ('viber', 'Viber'), // Pictures/Viber
        ('camera', 'Camera'),
        ('screenshots', 'Screenshots'),
        ('download', 'Download'),
      ];

      expect(sut.getDefaultKeepAlbumIds(albums), {
        'weixin',
        'wechat',
        'weixin-zh',
        'qq',
        'whatsapp',
        'telegram',
        'signal',
        'viber',
      });
    });
  });
}
