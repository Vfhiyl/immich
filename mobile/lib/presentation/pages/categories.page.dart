import 'dart:async';

import 'package:auto_route/auto_route.dart';
import 'package:flutter/material.dart';
import 'package:flutter_hooks/flutter_hooks.dart';
import 'package:hooks_riverpod/hooks_riverpod.dart';
import 'package:immich_mobile/domain/models/timeline.model.dart';
import 'package:immich_mobile/domain/services/timeline.service.dart';
import 'package:immich_mobile/extensions/build_context_extensions.dart';
import 'package:immich_mobile/generated/translations.g.dart';
import 'package:immich_mobile/models/search/search_filter.model.dart';
import 'package:immich_mobile/presentation/pages/search/paginated_search.provider.dart';
import 'package:immich_mobile/presentation/widgets/images/remote_image_provider.dart';
import 'package:immich_mobile/presentation/widgets/timeline/timeline.widget.dart';
import 'package:immich_mobile/providers/infrastructure/search.provider.dart';
import 'package:immich_mobile/providers/infrastructure/timeline.provider.dart';
import 'package:immich_mobile/routing/router.dart';
import 'package:immich_mobile/utils/image_url_builder.dart';
import 'package:immich_mobile/widgets/common/mesmerizing_sliver_app_bar.dart';
import 'package:openapi/api.dart' show SearchCategoryResponseDto;

/// The categories of the user's photos (only those the server lists: with enough photos of them)
final photoCategoriesProvider = FutureProvider.autoDispose<List<SearchCategoryResponseDto>>(
  (ref) async => await ref.watch(searchApiRepositoryProvider).getCategories() ?? const [],
);

/// The name of a category of photos (of the server's PHOTO_CATEGORIES)
String photoCategoryName(BuildContext context, String category) => switch (category) {
  'cat' => context.t.photo_category_cat,
  'dog' => context.t.photo_category_dog,
  'bird' => context.t.photo_category_bird,
  'horse' => context.t.photo_category_horse,
  'baby' => context.t.photo_category_baby,
  'fireworks' => context.t.photo_category_fireworks,
  'waterfall' => context.t.photo_category_waterfall,
  'snow' => context.t.photo_category_snow,
  'swimming-pool' => context.t.photo_category_swimming_pool,
  'stadium' => context.t.photo_category_stadium,
  'train' => context.t.photo_category_train,
  'airplane' => context.t.photo_category_airplane,
  'boat' => context.t.photo_category_boat,
  'bus' => context.t.photo_category_bus,
  'motorcycle' => context.t.photo_category_motorcycle,
  'cake' => context.t.photo_category_cake,
  'pizza' => context.t.photo_category_pizza,
  'moon' => context.t.photo_category_moon,
  'screenshot' => context.t.photo_category_screenshot,
  'document' => context.t.photo_category_document,
  'receipt' => context.t.photo_category_receipt,
  'identity-document' => context.t.photo_category_identity_document,
  _ => category,
};

@RoutePage()
class CategoriesPage extends ConsumerWidget {
  const CategoriesPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final categories = ref.watch(photoCategoriesProvider);
    return Scaffold(
      appBar: AppBar(title: Text(context.t.things)),
      body: categories.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (_, _) => Center(child: Text(context.t.no_results)),
        data: (items) => items.isEmpty
            ? Center(
                child: Padding(
                  padding: const EdgeInsets.all(32),
                  child: Text(context.t.no_results, textAlign: TextAlign.center),
                ),
              )
            : GridView.builder(
                padding: const EdgeInsets.all(16),
                gridDelegate: SliverGridDelegateWithMaxCrossAxisExtent(
                  maxCrossAxisExtent: context.width > 600 ? 200 : 180,
                  mainAxisSpacing: 12,
                  crossAxisSpacing: 12,
                  childAspectRatio: 0.85,
                ),
                itemCount: items.length,
                itemBuilder: (context, index) => _CategoryTile(item: items[index]),
              ),
      ),
    );
  }
}

class _CategoryTile extends ConsumerWidget {
  final SearchCategoryResponseDto item;

  const _CategoryTile({required this.item});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return GestureDetector(
      onTap: () => context.pushRoute(CategoryRoute(category: item.category, count: item.count)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: ClipRRect(
              borderRadius: const BorderRadius.all(Radius.circular(16)),
              child: SizedBox.expand(
                child: Image(
                  image: RemoteImageProvider(url: getThumbnailUrlForRemoteId(item.assetId)),
                  fit: BoxFit.cover,
                  errorBuilder: (_, _, _) => ColoredBox(color: context.colorScheme.surfaceContainerHigh),
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 8, 4, 0),
            child: Text(
              photoCategoryName(context, item.category),
              style: context.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w500),
              overflow: TextOverflow.ellipsis,
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Text(
              '${item.count}',
              style: context.textTheme.bodySmall?.copyWith(color: context.colorScheme.onSurfaceVariant),
            ),
          ),
        ],
      ),
    );
  }
}

/// The photos of a category, the newest first by day, a page at a time from the server
@RoutePage()
class CategoryPage extends HookConsumerWidget {
  final String category;
  final int? count;

  const CategoryPage({super.key, required this.category, this.count});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final provider = categoryAssetsProvider(category);
    final filter = useMemoized(
      () => SearchFilter(
        category: category,
        people: {},
        location: const SearchLocationFilter(),
        camera: const SearchCameraFilter(),
        date: const SearchDateFilter(),
        display: const SearchDisplayFilters(isNotInAlbum: false, isArchive: false, isFavorite: false),
        rating: const SearchRatingFilter(),
        mediaType: .other,
      ),
      [category],
    );
    void loadMore() => unawaited(ref.read(provider.notifier).search(filter));
    useEffect(() {
      unawaited(Future.microtask(loadMore));
      return null;
    }, [category]);

    final isLoading = ref.watch(provider.select((state) => state.isLoading));
    final hasMore = ref.watch(provider.select((state) => state.nextPage != null));

    return NotificationListener<ScrollUpdateNotification>(
      onNotification: (notification) {
        final metrics = notification.metrics;
        // the next page when less than a screen is left of what is loaded
        if (metrics.axis == Axis.vertical && metrics.maxScrollExtent - metrics.pixels < metrics.viewportDimension) {
          loadMore();
        }
        return false;
      },
      child: ProviderScope(
        overrides: [
          timelineServiceProvider.overrideWith((ref) {
            final notifier = ref.watch(provider.notifier);
            final service = ref
                .watch(timelineFactoryProvider)
                .fromAssetsInBuckets(
                  () => notifier.assets,
                  () => notifier.currentBuckets,
                  notifier.buckets,
                  TimelineOrigin.search,
                );
            ref.onDispose(service.dispose);
            return service;
          }),
        ],
        child: Timeline(
          appBar: MesmerizingSliverAppBar(title: photoCategoryName(context, category), count: count),
          groupBy: GroupAssetsBy.day,
          bottomSliverWidget: SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 32),
              child: Center(
                child: isLoading
                    ? const CircularProgressIndicator()
                    : hasMore
                    ? const SizedBox.shrink()
                    : Text(
                        context.t.search_no_more_result,
                        style: context.textTheme.bodyMedium?.copyWith(color: context.colorScheme.onSurfaceVariant),
                      ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
