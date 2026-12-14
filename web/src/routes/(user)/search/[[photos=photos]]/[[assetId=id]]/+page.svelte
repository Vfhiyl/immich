<script lang="ts">
  import ActionMenuItem from '#lib/components/ActionMenuItem.svelte';
  import OnEvents from '#lib/components/OnEvents.svelte';
  import ControlAppBar from '#lib/components/shared-components/ControlAppBar.svelte';
  import ButtonContextMenu from '#lib/components/shared-components/context-menu/ButtonContextMenu.svelte';
  import GalleryViewer from '#lib/components/shared-components/gallery-viewer/GalleryViewer.svelte';
  import SearchBar from '#lib/components/shared-components/search-bar/SearchBar.svelte';
  import AssetSelectControlBar from '#lib/components/timeline/AssetSelectControlBar.svelte';
  import ChangeDate from '#lib/components/timeline/actions/ChangeDateAction.svelte';
  import ChangeDescription from '#lib/components/timeline/actions/ChangeDescriptionAction.svelte';
  import ChangeLocation from '#lib/components/timeline/actions/ChangeLocationAction.svelte';
  import DeleteAssets from '#lib/components/timeline/actions/DeleteAssetsAction.svelte';
  import DownloadAction from '#lib/components/timeline/actions/DownloadAction.svelte';
  import FavoriteAction from '#lib/components/timeline/actions/FavoriteAction.svelte';
  import SetVisibilityAction from '#lib/components/timeline/actions/SetVisibilityAction.svelte';
  import { QueryParameter } from '#lib/constants.ts';
  import { assetMultiSelectManager } from '#lib/managers/asset-multi-select-manager.svelte.ts';
  import { searchManager } from '#lib/managers/search-manager.svelte.ts';
  import type { TimelineAsset, Viewport } from '#lib/managers/timeline-manager/types.ts';
  import { createPreloadedQuery } from '#lib/queries/client.ts';
  import { getUserConfigQuery } from '#lib/queries/config-user.query.ts';
  import { Route } from '#lib/route.ts';
  import { getAssetBulkActions } from '#lib/services/asset.service.ts';
  import { lang, locale } from '#lib/stores/preferences.store.ts';
  import { handlePromiseError } from '#lib/utils.ts';
  import { parseUtcDate } from '#lib/utils/date-time.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import { isAlbumsRoute, isPeopleRoute } from '#lib/utils/navigation.ts';
  import { getCategoryName } from '#lib/utils/photo-categories.ts';
  import { toTimelineAsset } from '#lib/utils/timeline-util.ts';
  import {
    AssetVisibility,
    SearchMatch,
    getPerson,
    getTagById,
    searchAll,
    searchAssets,
    searchSmart,
    type AlbumResponseDto,
    type AssetResponseDto,
    type MetadataSearchDto,
    type SearchResponseDto,
    type SearchSectionDto,
    type SmartSearchDto,
  } from '@immich/sdk';
  import { ActionButton, Button, CommandPaletteDefaultProvider, Icon, IconButton, LoadingSpinner } from '@immich/ui';
  import { mdiArrowLeft, mdiClose, mdiDotsVertical, mdiImageOffOutline, mdiSelectAll } from '@mdi/js';
  import { onMount, tick, untrack } from 'svelte';
  import { t } from 'svelte-i18n';
  import { afterNavigate, goto } from '$app/navigation';
  import { page } from '$app/state';

  const query = createPreloadedQuery(getUserConfigQuery);
  const config = $derived(query.data);

  const viewport: Viewport = $state({ width: 0, height: 0 });
  let searchResultsElement: HTMLElement | undefined = $state();

  // The GalleryViewer pushes it's own history state, which causes weird
  // behavior for history.back(). To prevent that we store the previous page
  // manually and navigate back to that.
  let previousRoute = $state<string>(Route.explore());

  let nextPage = $state(1);
  // a search in every way: whether its less relevant photos are asked for, whether there are any to ask for (told on
  // its last page), and that page and how many photos of it are shown (asked again with them, after those)
  let lessRelevant = $state(false);
  let hasLessRelevant = $state(false);
  let lastPage = { page: 1, shown: 0 };
  let searchResultAlbums: AlbumResponseDto[] = $state([]);
  // the photos found, in sections of how they match the text of a search in every way (one section without a match
  // for the other searches)
  type Section = { match?: SearchMatch; assets: AssetResponseDto[] };
  let sections: Section[] = $state([]);
  let sectionElements: HTMLElement[] = $state([]);
  const searchResultAssets = $derived(sections.flatMap((section) => section.assets));

  const removeAssets = (assetIds: Set<string>) => {
    for (const section of sections) {
      section.assets = section.assets.filter((asset) => !assetIds.has(asset.id));
    }
  };

  /**
  Adds the assets of a page, `matches` the sections they are in, in order (none: one section), but the first `skip`
  (shown already)
  */
  const addAssets = (assets: AssetResponseDto[], matches: SearchSectionDto[] = [], skip = 0) => {
    const runs = matches.length > 0 ? matches : [{ match: undefined, count: assets.length }];
    let start = 0;
    for (const { match, count } of runs) {
      const last = sections.at(-1);
      const added = assets.slice(Math.max(start, skip), start + count);
      start += count;
      if (added.length === 0) {
        continue;
      }
      if (last && last.match === match) {
        last.assets.push(...added);
      } else {
        sections.push({ match, assets: added });
      }
    }
  };
  let isLoading = $state(true);
  let scrollY = $state(0);
  let scrollYHistory = 0;

  type SearchTerms = MetadataSearchDto & Pick<SmartSearchDto, 'query' | 'queryAssetId'> & { all?: string };
  let searchQuery = $derived(page.url.searchParams.get(QueryParameter.QUERY));
  let terms = $derived<SearchTerms>(searchQuery ? JSON.parse(searchQuery) : {});
  let searchTermKeys = $derived(getObjectKeys(terms));

  $effect(() => {
    // we want this to *only* be reactive on `terms`
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    terms;
    untrack(() => handlePromiseError(onSearchQueryUpdate()));
  });

  $effect(() => {
    if (scrollY) {
      scrollYHistory = scrollY;
    }
  });

  afterNavigate(({ from, shallow, type }) => {
    if (shallow && type === 'goto') return;

    // Prevent setting previousRoute to the current page.
    if (from?.url && from.route.id !== page.route.id) {
      previousRoute = from.url.href;
    }
    const route = from?.route?.id;

    if (isPeopleRoute(route)) {
      previousRoute = Route.photos();
    }

    if (isAlbumsRoute(route)) {
      previousRoute = Route.explore();
    }

    tick()
      .then(() => {
        window.scrollTo(0, scrollYHistory);
      })
      .catch(() => {
        // do nothing
      });
  });

  const onAssetDelete = (assetIds: string[]) => {
    removeAssets(new Set(assetIds));
  };

  const handleSetVisibility = (assetIds: string[]) => {
    assetMultiSelectManager.clear();
    onAssetDelete(assetIds);
  };

  const handleSelectAll = () => {
    assetMultiSelectManager.selectAssets(searchResultAssets.map((asset) => toTimelineAsset(asset)));
  };

  async function onSearchQueryUpdate() {
    nextPage = 1;
    lessRelevant = false;
    hasLessRelevant = false;
    lastPage = { page: 1, shown: 0 };
    sections = [];
    searchResultAlbums = [];
    await loadNextPage(true);
  }

  // eslint-disable-next-line svelte/valid-prop-names-in-kit-pages
  export const loadNextPage = async (force?: boolean) => {
    if (!nextPage || (isLoading && !force)) {
      return;
    }
    isLoading = true;

    const searchDto: SearchTerms = {
      page: nextPage,
      withExif: true,
      ...terms,
    };
    // (the photos of this page shown already: of the last page of the photos that match, before the less relevant)
    const skip = nextPage === lastPage.page ? lastPage.shown : 0;

    try {
      const { all, ...rest } = searchDto;
      let matches: SearchSectionDto[] | undefined;
      let response: SearchResponseDto;
      if (all) {
        const found = await searchAll({
          searchAllDto: { visibility: AssetVisibility.Timeline, ...rest, query: all, language: $lang, lessRelevant },
        });
        response = found;
        matches = found.sections;
        hasLessRelevant = found.lessRelevant;
      } else if (('query' in rest || 'queryAssetId' in rest) && config.machineLearning.clip.enabled) {
        response = await searchSmart({
          smartSearchDto: { visibility: AssetVisibility.Timeline, ...rest, language: $lang },
        });
      } else {
        response = await searchAssets({ metadataSearchDto: { visibility: AssetVisibility.Timeline, ...rest } });
      }

      const { albums, assets } = response;
      searchResultAlbums.push(...albums.items);
      addAssets(assets.items, matches, skip);

      lastPage = { page: nextPage, shown: assets.items.length };
      nextPage = Number(assets.nextPage) || 0;
    } catch (error) {
      handleError(error, $t('loading_search_results_failed'));
    } finally {
      isLoading = false;
    }
  };

  /** The less relevant photos of a search in every way, after those shown: from the last page again, with them */
  const showLessRelevant = async () => {
    lessRelevant = true;
    hasLessRelevant = false;
    nextPage = lastPage.page;
    await loadNextPage(true);
  };

  const sectionTitles: Record<SearchMatch, string> = $derived({
    [SearchMatch.Text]: $t('search_section_text'),
    [SearchMatch.Visual]: $t('search_section_visual'),
    [SearchMatch.PartialText]: $t('search_section_partial_text'),
    [SearchMatch.LessVisual]: $t('search_section_less_visual'),
  });

  function getHumanReadableDate(dateString: string) {
    const date = parseUtcDate(dateString).startOf('day');
    return date.toLocaleString(
      {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      },
      { locale: $locale },
    );
  }

  function getHumanReadableSearchKey(key: keyof SearchTerms): string {
    const keyMap: Partial<Record<keyof SearchTerms, string>> = {
      takenAfter: $t('start_date'),
      takenBefore: $t('end_date'),
      visibility: $t('in_archive'),
      isFavorite: $t('favorite'),
      isNotInAlbum: $t('not_in_any_album'),
      type: $t('media_type'),
      all: $t('all'),
      category: $t('things'),
      query: $t('context'),
      city: $t('city'),
      country: $t('country'),
      state: $t('state'),
      make: $t('camera_brand'),
      model: $t('camera_model'),
      lensModel: $t('lens_model'),
      personIds: $t('people'),
      tagIds: $t('tags'),
      originalFileName: $t('file_name_text'),
      originalPath: $t('full_path_or_folder'),
      description: $t('description'),
      queryAssetId: $t('query_asset_id'),
      ocr: $t('ocr'),
    };
    return keyMap[key] || key;
  }

  async function getPersonName(personIds: string[]) {
    const personNames = await Promise.all(
      personIds.map(async (personId) => {
        const person = await getPerson({ id: personId });

        if (person.name === '') {
          return $t('no_name');
        }

        return person.name;
      }),
    );

    return personNames.join(', ');
  }

  async function getTagNames(tagIds: string[] | null) {
    if (tagIds === null) {
      return $t('untagged');
    }
    const tagNames = await Promise.all(
      tagIds.map(async (tagId) => {
        const tag = await getTagById({ id: tagId });

        return tag.value;
      }),
    );

    return tagNames.join(', ');
  }

  const onAlbumAddAssets = ({ assetIds }: { assetIds: string[] }) => {
    assetMultiSelectManager.clear();

    if (terms.isNotInAlbum) {
      removeAssets(new Set(assetIds));
    }
  };

  const onAssetsArchive = (assetIds: string[]) => {
    if (!terms.visibility || terms.visibility === AssetVisibility.Timeline) {
      removeAssets(new Set(assetIds));
    }
  };

  // TODO: add back in opposite case
  const onAssetsUnarchive = (assets: TimelineAsset[]) => {
    if (terms.visibility === AssetVisibility.Archive) {
      removeAssets(new Set(assets.map((asset) => asset.id)));
    }
  };

  function getObjectKeys<T extends object>(obj: T): (keyof T)[] {
    return Object.keys(obj) as (keyof T)[];
  }

  function removeFilter(key: keyof SearchTerms) {
    delete terms[key];
    assetMultiSelectManager.clear();
    void goto(Route.search(terms));
    searchManager.setQuery(terms);
  }

  onMount(() => searchManager.setQuery(terms));
</script>

<svelte:window bind:scrollY />
<OnEvents {onAlbumAddAssets} {onAssetsArchive} {onAssetsUnarchive} />

{#if searchTermKeys.length > 0}
  <section id="search-chips" class="mx-auto mt-24 w-full max-w-7xl px-4 sm:px-8 lg:px-12">
    <div class="flex w-full flex-wrap place-content-center place-items-center gap-2.5 sm:gap-3">
      {#each searchTermKeys as searchKey (searchKey)}
        {const value = $derived(terms[searchKey])}
        <div
          class="inline-flex max-w-full items-center rounded-full bg-primary/10 py-1 ps-1 pe-1 text-xs text-primary ring-1 ring-primary/15 transition-shadow hover:ring-primary/25 dark:bg-immich-dark-primary/15 dark:text-immich-dark-primary dark:ring-immich-dark-primary/20 dark:hover:ring-immich-dark-primary/30"
        >
          <span
            class="shrink-0 rounded-full bg-primary px-3 py-1.5 font-medium text-light dark:bg-immich-dark-primary dark:text-immich-dark-gray"
          >
            {getHumanReadableSearchKey(searchKey as keyof SearchTerms)}
          </span>

          {#if value !== true}
            <span class="max-w-[min(36rem,55vw)] min-w-0 truncate px-3 py-1.5 text-immich-fg dark:text-immich-dark-fg">
              {#if (searchKey === 'takenAfter' || searchKey === 'takenBefore') && typeof value === 'string'}
                {getHumanReadableDate(value)}
              {:else if searchKey === 'personIds' && Array.isArray(value)}
                {#await getPersonName(value) then personName}
                  {personName}
                {/await}
              {:else if searchKey === 'tagIds' && (Array.isArray(value) || value === null)}
                {#await getTagNames(value) then tagNames}
                  {tagNames}
                {/await}
              {:else if searchKey === 'category' && typeof value === 'string'}
                {getCategoryName(value)}
              {:else if searchKey === 'rating'}
                {$t('rating_count', { values: { count: value ?? 0 } })}
              {:else if value === null || value === ''}
                {$t('unknown')}
              {:else}
                {value}
              {/if}
            </span>
          {/if}

          <button
            type="button"
            class="ms-0.5 flex size-7 shrink-0 items-center justify-center rounded-full text-primary outline-offset-2 outline-immich-primary transition-colors hover:bg-primary/15 focus-visible:outline-2 dark:text-immich-dark-primary dark:outline-immich-dark-primary dark:hover:bg-immich-dark-primary/20"
            aria-label={$t('remove_filter')}
            title={$t('remove_filter')}
            onclick={() => removeFilter(searchKey)}
          >
            <Icon icon={mdiClose} size="14" />
          </button>
        </div>
      {/each}
    </div>
  </section>
{/if}

<section
  class="m-4 mb-12 max-h-screen bg-immich-bg dark:bg-immich-dark-bg"
  bind:clientHeight={viewport.height}
  bind:clientWidth={viewport.width}
  bind:this={searchResultsElement}
>
  <section id="search-content">
    {#if searchResultAssets.length > 0}
      {#each sections as section, index (index)}
        {#if section.assets.length > 0}
          <section bind:this={sectionElements[index]}>
            {#if section.match}
              <h2 class="mt-4 mb-3 text-sm font-medium text-gray-600 dark:text-gray-300">
                {sectionTitles[section.match]}
              </h2>
            {/if}
            <GalleryViewer
              bind:assets={section.assets}
              viewerAssets={searchResultAssets}
              withViewer={index === sections.findIndex(({ assets }) => assets.length > 0)}
              onRemove={(assetId) => removeAssets(new Set([assetId]))}
              assetInteraction={assetMultiSelectManager}
              onEndReached={index === sections.length - 1 ? loadNextPage : undefined}
              showArchiveIcon={true}
              {viewport}
              onReload={onSearchQueryUpdate}
              slidingWindowOffset={sectionElements[index]?.offsetTop ?? searchResultsElement?.offsetTop ?? 0}
            />
          </section>
        {/if}
      {/each}
    {:else if !isLoading}
      <div class="flex min-h-[calc(66vh-11rem)] w-full place-content-center items-center dark:text-white">
        <div class="flex flex-col content-center items-center text-center">
          <Icon icon={mdiImageOffOutline} size="3.5em" />
          <p class="mt-5 text-3xl font-medium">{$t('no_results')}</p>
          <p class="text-base font-normal">{$t('no_results_description')}</p>
        </div>
      </div>
    {/if}

    {#if isLoading}
      <div class="flex items-center justify-center py-16">
        <LoadingSpinner size="giant" />
      </div>
    {:else if hasLessRelevant && !nextPage}
      <div class="flex justify-center py-8">
        <Button shape="round" color="secondary" size="small" onclick={() => handlePromiseError(showLessRelevant())}>
          {$t('search_show_less_relevant')}
        </Button>
      </div>
    {/if}
  </section>

  <section>
    {#if assetMultiSelectManager.selectionActive}
      <div class="fixed inset-s-0 top-0 z-2 w-full">
        <AssetSelectControlBar>
          {const Actions = $derived(getAssetBulkActions($t))}
          <CommandPaletteDefaultProvider name={$t('assets')} actions={Object.values(Actions)} />

          <ActionButton action={Actions.CreateSharedLink} />
          <IconButton
            shape="round"
            color="secondary"
            variant="ghost"
            aria-label={$t('select_all')}
            icon={mdiSelectAll}
            onclick={handleSelectAll}
          />
          <ActionButton action={Actions.AddToAlbum} />
          {#if assetMultiSelectManager.isAllUserOwned}
            <FavoriteAction
              removeFavorite={assetMultiSelectManager.isAllFavorite}
              onFavorite={(ids, isFavorite) => {
                for (const id of ids) {
                  const asset = searchResultAssets.find((asset) => asset.id === id);
                  if (asset) {
                    asset.isFavorite = isFavorite;
                  }
                }
              }}
            />

            <ButtonContextMenu icon={mdiDotsVertical} title={$t('menu')}>
              <ActionMenuItem action={Actions.AddToAlbum} />
              <DownloadAction menuItem />
              <ChangeDate menuItem />
              <ChangeDescription menuItem />
              <ChangeLocation menuItem />
              <ActionMenuItem action={Actions.Archive} />
              <ActionMenuItem action={Actions.Unarchive} />
              <SetVisibilityAction menuItem onVisibilitySet={handleSetVisibility} />
              <ActionMenuItem action={Actions.Tag} />

              <DeleteAssets menuItem {onAssetDelete} onUndoDelete={onSearchQueryUpdate} />

              <hr />
              <ActionMenuItem action={Actions.RegenerateThumbnailJob} />
              <ActionMenuItem action={Actions.RefreshMetadataJob} />
              <ActionMenuItem action={Actions.TranscodeVideoJob} />
            </ButtonContextMenu>
          {:else}
            <DownloadAction />
          {/if}
        </AssetSelectControlBar>
      </div>
    {:else}
      <div class="fixed inset-s-0 top-0 z-2 w-full">
        <ControlAppBar onClose={() => goto(previousRoute)} backIcon={mdiArrowLeft}>
          <div class="mx-auto w-full max-w-2xl pe-2">
            <SearchBar grayTheme={false} />
          </div>
        </ControlAppBar>
      </div>
    {/if}
  </section>
</section>
