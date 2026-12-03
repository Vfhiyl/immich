<script lang="ts">
  import UserPageLayout from '#lib/components/layouts/UserPageLayout.svelte';
  import EmptyPlaceholder from '#lib/components/shared-components/EmptyPlaceholder.svelte';
  import { Route } from '#lib/route.ts';
  import { getAssetMediaUrl } from '#lib/utils.ts';
  import { getCategoryName } from '#lib/utils/photo-categories.ts';
  import { AssetMediaSize } from '@immich/sdk';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  type Props = {
    data: PageData;
  };

  let { data }: Props = $props();
</script>

<!-- the categories of the photos of the user (those with enough of them), each opening its photos -->
<UserPageLayout title={data.meta.title}>
  {#if data.categories.length > 0}
    <div class="grid grid-auto-fill-36 gap-4 pb-8" data-testid="categories">
      {#each data.categories as item (item.category)}
        <a href={Route.category({ category: item.category })} class="group" draggable="false">
          <div class="overflow-hidden rounded-xl">
            <img
              src={getAssetMediaUrl({ id: item.assetId, size: AssetMediaSize.Thumbnail })}
              alt={getCategoryName(item.category)}
              class="aspect-square w-full object-cover transition-transform group-hover:scale-105"
            />
          </div>
          <p class="mt-2 px-1 text-sm font-medium dark:text-immich-dark-fg">{getCategoryName(item.category)}</p>
          <p class="px-1 text-xs text-gray-500 dark:text-gray-400">
            {$t('items_count', { values: { count: item.count } })}
          </p>
        </a>
      {/each}
    </div>
  {:else}
    <EmptyPlaceholder text={$t('no_results')} class="mx-auto mt-10" />
  {/if}
</UserPageLayout>
