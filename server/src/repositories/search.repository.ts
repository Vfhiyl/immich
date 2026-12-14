import { Injectable } from '@nestjs/common';
import {
  sql,
  type Kysely,
  type OrderByDirection,
  type RawBuilder,
  type SelectQueryBuilder,
  type Selectable,
  type ShallowDehydrateObject,
  type SqlBool,
} from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import z from 'zod';
import { columns } from 'src/database.js';
import { DummyValue, GenerateSql } from 'src/decorators.js';
import { MapAsset } from 'src/dtos/asset-response.dto.js';
import { SearchFilter, SearchOrder } from 'src/dtos/search.dto.js';
import { AssetStatus, AssetType, AssetVisibility, SearchMatch, VectorIndex } from 'src/enum.js';
import { setVectorSearch } from 'src/repositories/database.repository.js';
import { DB } from 'src/schema/index.js';
import { AssetExifTable } from 'src/schema/tables/asset-exif.table.js';
import {
  anyUuid,
  searchAssetBuilder,
  searchAssetBuilderLegacy,
  searchMetadataV3Examples,
  searchRandomV3Examples,
  searchSmartV3Examples,
  searchStatisticsV3Examples,
  tokenizeForSearch,
  withExifInner,
  withSearchOrder,
} from 'src/utils/database.js';
import { paginationHelper, type PaginationOptions } from 'src/utils/pagination.js';
import { LISTED_MINIMUM, getPhotoCategories } from 'src/utils/photo-categories.js';
import { backgroundOf } from 'src/utils/score-mixture.js';

export interface SearchAssetIdOptions {
  checksum?: Buffer;
  id?: string;
}

export interface SearchUserIdOptions {
  libraryId?: string | null;
  userIds?: string[];
}

export type SearchIdOptions = SearchAssetIdOptions & SearchUserIdOptions;

export interface SearchStatusOptions {
  isEncoded?: boolean;
  isFavorite?: boolean;
  isMotion?: boolean;
  isOffline?: boolean;
  isNotInAlbum?: boolean;
  type?: AssetType;
  status?: AssetStatus;
  withArchived?: boolean;
  withDeleted?: boolean;
  visibility?: AssetVisibility;
}

export interface SearchOneToOneRelationOptions {
  withExif?: boolean;
  withStacked?: boolean;
}

export interface SearchRelationOptions extends SearchOneToOneRelationOptions {
  withFaces?: boolean;
  withPeople?: boolean;
  /** whose version of the people to select, required when selecting faces or people */
  viewingUserId?: string;
}

export interface SearchDateOptions {
  createdBefore?: Date;
  createdAfter?: Date;
  takenBefore?: Date;
  takenAfter?: Date;
  trashedBefore?: Date;
  trashedAfter?: Date;
  updatedBefore?: Date;
  updatedAfter?: Date;
}

export interface SearchPathOptions {
  /** photos of this category (see PHOTO_CATEGORIES) */
  category?: string;
  encodedVideoPath?: string;
  originalFileName?: string;
  originalPath?: string;
  previewPath?: string;
  thumbnailPath?: string;
}

export interface SearchExifOptions {
  city?: string | null;
  country?: string | null;
  lensModel?: string | null;
  make?: string | null;
  model?: string | null;
  state?: string | null;
  description?: string | null;
  rating?: number | null;
}

export interface SearchEmbeddingOptions {
  embedding: string;
  userIds: string[];
}

export interface SearchOcrOptions {
  ocr?: string;
}

export interface SearchPeopleOptions {
  personIds?: string[];
}

export interface SearchTagOptions {
  tagIds?: string[] | null;
}

export interface SearchAlbumOptions {
  albumIds?: string[];
}

export interface SearchOrderOptions {
  orderDirection?: 'asc' | 'desc';
}

export interface SearchPaginationOptions {
  page: number;
  size: number;
}

type BaseAssetSearchOptions = SearchDateOptions &
  SearchIdOptions &
  SearchExifOptions &
  SearchOrderOptions &
  SearchPathOptions &
  SearchStatusOptions &
  SearchUserIdOptions &
  SearchPeopleOptions &
  SearchTagOptions &
  SearchAlbumOptions &
  SearchOcrOptions;

export type AssetSearchOptions = Omit<BaseAssetSearchOptions, 'visibility'> &
  SearchRelationOptions & { visibility?: AssetVisibility | 'not-locked' };

export type AssetSearchBuilderOptions = Omit<AssetSearchOptions, 'orderDirection'>;

export interface AssetSearchScope {
  userIds: string[];
  lockedOwnerId: string;
  /** whose version of the people to select, required when selecting faces or people */
  viewingUserId?: string;
}

export interface AssetSearchBuilderV3Options {
  filter?: SearchFilter;
  withExif?: boolean;
  withFaces?: boolean;
  withPeople?: boolean;
  withStacked?: boolean;
  order?: SearchOrder;
}

export type SmartSearchOptions = SearchDateOptions &
  SearchEmbeddingOptions &
  SearchExifOptions &
  SearchOneToOneRelationOptions &
  Omit<SearchStatusOptions, 'visibility'> &
  SearchUserIdOptions &
  SearchPeopleOptions &
  SearchTagOptions &
  SearchOcrOptions & {
    visibility?: AssetVisibility | 'not-locked';
    viewingUserId?: string;
    /** Only the photos that match a query by text (within its line: SMART_SEARCH_LINES) */
    cutOff?: boolean;
    /** The model of the embeddings (not `model`: of the camera), whose line a search by text takes */
    embeddingModel?: string;
  };

export type AllSearchOptions = Omit<SmartSearchOptions, 'embedding' | 'cutOff'> & {
  /** the text to find in photos, their file names and descriptions */
  text: string;
  /** the embedding of the text, to find the photos it describes (none: only those with the text) */
  embedding?: string;
  /** the less relevant photos too, after those that match */
  lessRelevant?: boolean;
};

export type LargeAssetSearchOptions = AssetSearchOptions & { minFileSize?: number };

export interface FaceEmbeddingSearch extends Omit<SearchEmbeddingOptions, 'userIds'> {
  clusterGroupId: string;
  hasPerson?: boolean;
  numResults: number;
  maxDistance: number;
  minBirthDate?: Date | null;
}

export interface FaceSearchResult {
  distance: number;
  id: string;
  personGroupId: string | null;
}

export interface AssetDuplicateResult {
  assetId: string;
  duplicateId: string | null;
  distance: number;
}

export interface GetStatesOptions {
  country?: string;
}

export interface GetCitiesOptions extends GetStatesOptions {
  state?: string;
}

export interface GetCameraModelsOptions {
  make?: string;
  lensModel?: string;
}

export interface GetCameraMakesOptions {
  model?: string;
  lensModel?: string;
}

export interface GetCameraLensModelsOptions {
  make?: string;
  model?: string;
}

/**
Where a search by text draws the line between the photos it shows as matching and the rest, shown after them as less
relevant on request: a debiased similarity (1 - the debiased distance) of each model, the same for every query and
library. Measured (misc/measure/search-tiers.py: COCO val2017, scenes of Places365 and documents, photos of babies of
Open Images, in English and Chinese; libraries where the photos of the query make 5%, 20% or 50% of them, and without
any): the line of the best F1 over them all, that shows no more photos for a query of what a library has none of than
the rule before (3 standard deviations above the mean of its scores over the library). That rule, on the scores of the query over the library, found none for "小朋友" in a library
half of which were photos of children (photos of what makes much of a library do not stand out of it: none from 20%)
*/
export const SMART_SEARCH_LINES: Record<string, number> = {
  'ViT-B-32__openai': -0.0025,
  'ViT-B-16-SigLIP2__webli': 0.0275,
  'ViT-L-16-SigLIP2-256__webli': 0.0275,
  'ViT-SO400M-16-SigLIP2-256__webli': 0.0325,
};

/**
The line of a search by text with a model not measured (not in SMART_SEARCH_LINES): SMART_SEARCH_MIXTURE.deviations
standard deviations above the mean similarity of the photos the query is not about, as a mixture of two normal
distributions tells them apart in a sample of the library (backgroundOf). Measured with the models of
SMART_SEARCH_LINES (as if they were not): 5 for every one of them, about as good as their lines where the photos of a
query are few, and where they are half of a library still about as good as where they are 5% (F1 0.53 to 0.60 for
SigLIP2, from 0.00). It replaced 3 deviations above the mean of all of them (misc/measure/search-cutoff.py), which
found none once they made a fifth of a library
*/
export const SMART_SEARCH_MIXTURE = { deviations: 5, sample: 2000 };

/**
Photos that come up for any query ("hubs": cards of a big word scored about 3 deviations above the mean for almost
any short Chinese query) are lowered by how similar they are to queries in general: s' = s - weight * bias, with
bias the mean similarity to the `neighbours` nearest words of a fixed bank (Nearest Neighbor Normalization, EMNLP
2024; see SmartSearchTable.bias). Measured (misc/measure/search-hubs.py, cards of big words added to COCO): with
weight 1.25 and 128 words, a card passed the cut-off for 1% of Chinese queries rather than 88% (SigLIP2), and F1 rose
from 0.43 to 0.54 in Chinese, 0.51 to 0.54 in English (ViT-B-32). Every photo is compared (see searchNearestByText)
*/
export const SMART_SEARCH_DEBIAS = { weight: 1.25, neighbours: 128 };

/** The distance of a photo to a query once its bias is taken off (photos without one yet: the mean bias) */
const debiased = (embedding: string, meanBias: number) =>
  sql<number>`(smart_search.embedding <=> ${embedding}) + ${SMART_SEARCH_DEBIAS.weight} * coalesce(smart_search.bias, ${meanBias})`;

/**
The largest debiased distance of the photos a search by text shows as matching (SMART_SEARCH_LINES for `model`, else
SMART_SEARCH_MIXTURE), and the mean bias. The distances of SMART_SEARCH_MIXTURE are those of the whole library when it
is not much larger than the sample (or unknown), else of a sample of its rows at random, not of its pages (SYSTEM) cut
by a LIMIT, which takes the rows first on the disk (a reported library of 4,426 photos showed up to 44% more photos
than by all of them)
*/
const getSmartSearchLine = async (trx: Kysely<DB>, embedding: string, model?: string) => {
  const { sample, deviations } = SMART_SEARCH_MIXTURE;
  const { rows: tables } = await sql<{ rows: number; meanBias: number | null }>`
    select reltuples as rows, biases."meanBias"
    from pg_class, (select avg(bias) as "meanBias" from smart_search) biases
    where oid = 'smart_search'::regclass
  `.execute(trx);
  const library = Number(tables[0]?.rows ?? -1);
  const meanBias = Number(tables[0]?.meanBias ?? 0);
  const line = model === undefined ? undefined : SMART_SEARCH_LINES[model];
  if (line !== undefined) {
    return { maxDistance: 1 - line, meanBias };
  }
  const share = library > sample * 1.5 ? (100 * sample) / library : undefined;
  const { rows } = await sql<{ distance: number }>`
    select ${debiased(embedding, meanBias)} as distance
    from smart_search ${share === undefined ? sql`` : sql`tablesample bernoulli (${sql.lit(share)}) repeatable (0)`}
  `.execute(trx);
  if (rows.length === 0) {
    return;
  }
  // (by similarity: the lower distribution is of the photos it is not about)
  const { mean, deviation } = backgroundOf(rows.map(({ distance }) => 1 - Number(distance)));
  return { maxDistance: 1 - (mean + deviations * deviation), meanBias };
};

type SearchLine = NonNullable<Awaited<ReturnType<typeof getSmartSearchLine>>>;

/**
The ids of the photos of a search by `embedding` (its filters in `search`, joined with smart_search), nearest first,
`take` of them from `skip` (and one more, to tell a next page). The nearest are taken by the vector index in a
materialized CTE, with every filter but the distance, which applies outside it: pgvector ends an iterative scan with
a distance filter in the same query early (a reported search for "cat" got 32 of the 47 photos within its cut-off),
and a relaxed order is put in order outside (https://github.com/pgvector/pgvector#iterative-index-scans, `+ 0` for
Postgres 17+)
*/
const searchNearest = async (
  trx: Kysely<DB>,
  search: SelectQueryBuilder<DB, 'asset' | 'smart_search', object>,
  embedding: string,
  { skip, take }: { skip: number; take: number },
) => {
  const rows = await trx
    .with(
      (cte) => cte('nearest').materialized(),
      () =>
        search
          .select(['asset.id as id', sql<number>`smart_search.embedding <=> ${embedding}`.as('distance')])
          .orderBy(sql`smart_search.embedding <=> ${embedding}`)
          .limit(skip + take + 1),
    )
    .selectFrom('nearest')
    .select('id')
    .orderBy(sql`distance + 0`)
    .orderBy(sql`id`)
    .limit(take + 1)
    .offset(skip)
    .execute();
  return rows.map(({ id }) => id as string);
};

/**
The photos of a search by text (its filters in `search`, joined with smart_search) on one side of its `line`: within
it, or `beyond` it (the less relevant), with their debiased distance; without those `excluded` (a condition on the
asset, evaluated on those of that side only). Every photo is compared, in one query: the vector index orders by the
distance, not by the debiased one, and the nearest by it up to where no photo past them could be within the line are
most of a library (a reported one of 6,867 photos: 6,407, for 125 shown), which took twice as many at each of up to 5
queries (4-6 s). Measured on 70,000 photos, 15 queries: the same photos in the same order, in a tenth of the time
*/
const nearestByText = (
  trx: Kysely<DB>,
  search: SelectQueryBuilder<DB, 'asset' | 'smart_search', object>,
  embedding: string,
  { maxDistance, meanBias }: SearchLine,
  { beyond = false, excluded }: { beyond?: boolean; excluded?: RawBuilder<SqlBool> } = {},
) =>
  trx
    .with(
      (cte) => cte('nearest').materialized(),
      () =>
        search
          .select(['asset.id as id', debiased(embedding, meanBias).as('debiased')])
          .where(debiased(embedding, meanBias), beyond ? '>' : '<=', maxDistance),
    )
    .selectFrom('nearest')
    .innerJoin('asset', 'asset.id', 'nearest.id')
    .$if(!!excluded, (qb) => qb.where((eb) => eb.not(excluded!)));

/** The ids of `nearest` (nearestByText), nearest first, `take` of them from `skip` */
const idsOf = async (nearest: ReturnType<typeof nearestByText>, { skip, take }: { skip: number; take: number }) => {
  const rows = await nearest
    .select('nearest.id')
    .orderBy('nearest.debiased')
    .orderBy('nearest.id')
    .limit(take)
    .offset(skip)
    .execute();
  return rows.map(({ id }) => id as string);
};

/**
The ids of the photos of a search by text (its filters in `search`, joined with smart_search) that match it (within its
line, for `model`), nearest first, `take` of them from `skip` (and one more, to tell a next page)
*/
const searchNearestByText = async (
  trx: Kysely<DB>,
  search: SelectQueryBuilder<DB, 'asset' | 'smart_search', object>,
  embedding: string,
  { skip, take }: { skip: number; take: number },
  model?: string,
) => {
  const line = await getSmartSearchLine(trx, embedding, model);
  return line ? idsOf(nearestByText(trx, search, embedding, line), { skip, take: take + 1 }) : [];
};

/**
Whether a photo's text matches `text`, and how well (1 for the words as they are, else their similarity to the text of
the photo, 0 to 1): the text in the photo (OCR, by words: as the search of text in photos), its file name or its
description (the text in them: as their searches). `contains`: it has the text as it is, all of its words (OCR: a
similarity of 1, the words of the text in a row); else only some of them match, as "朋友" (a friend) for "小朋友" (a
child): split into pairs of characters, one of two is a similarity of 0.5, pg_trgm's threshold
*/
const textMatch = (text: string) => {
  const words = tokenizeForSearch(text).join(' ');
  const like = sql`'%' || f_unaccent(${text}) || '%'`;
  const named = sql<SqlBool>`(
    f_unaccent(asset."originalFileName") ilike ${like}
    or exists (select from asset_exif e where e."assetId" = asset.id and f_unaccent(e.description) ilike ${like})
  )`;
  const ocr = sql<SqlBool>`f_unaccent(o.text) %>> f_unaccent(${words})`;
  return {
    matches: sql<SqlBool>`(${named} or exists (select from ocr_search o where o."assetId" = asset.id and ${ocr}))`,
    contains: sql<SqlBool>`(${named} or exists (
      select from ocr_search o
      where o."assetId" = asset.id and ${ocr} and strict_word_similarity(f_unaccent(${words}), f_unaccent(o.text)) >= 1
    ))`,
    rank: sql<number>`greatest(
      (f_unaccent(asset."originalFileName") ilike ${like})::int,
      (select (f_unaccent(e.description) ilike ${like})::int from asset_exif e where e."assetId" = asset.id),
      (select strict_word_similarity(f_unaccent(${words}), f_unaccent(o.text)) from ocr_search o where o."assetId" = asset.id)
    )`,
  };
};

/** A section of the photos of a search: how many there are, and their ids, `take` of them from `skip` */
type Section = {
  count: () => Promise<number>;
  ids: (page: { skip: number; take: number }) => Promise<string[]>;
};

/**
The ids of a page of the photos of `sections` (one after the other), `take` of them from `skip`, by section (those with
some only), and whether a page follows. A section is counted only when the page starts past its first photo
*/
const pageOf = async <T>(sections: Array<[T, Section]>, { skip, take }: { skip: number; take: number }) => {
  const pages: Array<{ match: T; ids: string[] }> = [];
  let offset = skip;
  // (one more, to tell a next page)
  let room = take + 1;
  for (const [match, section] of sections) {
    if (room === 0) {
      break;
    }
    if (offset > 0) {
      const count = await section.count();
      if (offset >= count) {
        offset -= count;
        continue;
      }
    }
    const ids = await section.ids({ skip: offset, take: room });
    offset = 0;
    room -= ids.length;
    if (ids.length > 0) {
      pages.push({ match, ids });
    }
  }
  const hasNextPage = room === 0;
  if (hasNextPage) {
    const last = pages.at(-1)!;
    last.ids = last.ids.slice(0, -1);
    if (last.ids.length === 0) {
      pages.pop();
    }
  }
  return { pages, hasNextPage };
};

/** `items` in the order of `ids` */
const inOrder = <T extends { id: string }>(ids: string[], items: T[]) => {
  const byId = new Map(items.map((item) => [item.id, item]));
  return ids.flatMap((id) => byId.get(id) ?? []);
};

@Injectable()
export class SearchRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  // TODO(v4): remove with the deprecated flat-field search API
  @GenerateSql({
    params: [
      { page: 1, size: 100 },
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  async searchMetadata(pagination: SearchPaginationOptions, options: AssetSearchOptions) {
    const orderDirection = (options.orderDirection?.toLowerCase() || 'desc') as OrderByDirection;
    const items = await searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .orderBy('asset.fileCreatedAt', orderDirection)
      .orderBy('asset.id', orderDirection)
      .limit(pagination.size + 1)
      .offset((pagination.page - 1) * pagination.size)
      .execute();

    return paginationHelper(items, pagination.size);
  }

  // TODO(v4): remove with the deprecated flat-field search API
  @GenerateSql({
    params: [
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchStatistics(options: AssetSearchOptions) {
    return searchAssetBuilderLegacy(this.db, options)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  // TODO(v4): remove with the deprecated flat-field search API
  @GenerateSql({
    params: [
      100,
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  async searchRandom(size: number, options: AssetSearchOptions) {
    return searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .orderBy(sql`random()`)
      .limit(size)
      .execute();
  }

  // TODO(v4): remove with the deprecated flat-field search API
  @GenerateSql({
    params: [
      100,
      {
        takenAfter: DummyValue.DATE,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchLargeAssets(size: number, options: LargeAssetSearchOptions) {
    const orderDirection = (options.orderDirection?.toLowerCase() || 'desc') as OrderByDirection;
    return searchAssetBuilderLegacy(this.db, options)
      .select(columns.searchAsset)
      .$call(withExifInner)
      .$if(options.visibility !== AssetVisibility.Hidden, (qb) =>
        qb.where('asset.visibility', '!=', sql.lit(AssetVisibility.Hidden)),
      )
      .where('asset_exif.fileSizeInByte', '>', options.minFileSize || 0)
      .orderBy('asset_exif.fileSizeInByte', orderDirection)
      .limit(size)
      .execute();
  }

  // TODO(v4): remove with the deprecated flat-field search API
  @GenerateSql({
    params: [
      { page: 1, size: 200 },
      {
        takenAfter: DummyValue.DATE,
        embedding: DummyValue.VECTOR,
        lensModel: DummyValue.STRING,
        withStacked: true,
        isFavorite: true,
        userIds: [DummyValue.UUID],
      },
    ],
  })
  searchSmart(pagination: SearchPaginationOptions, options: SmartSearchOptions) {
    if (!z.int().min(1).max(1000).safeParse(pagination.size).success) {
      throw new Error(`Invalid value for 'size': ${pagination.size}`);
    }

    return this.db.transaction().execute(async (trx) => {
      if (!options.cutOff) {
        await setVectorSearch(trx, VectorIndex.Clip, pagination.page * pagination.size + 1, { exact: true });
      }
      const joined = () =>
        searchAssetBuilderLegacy(trx, options).innerJoin('smart_search', 'asset.id', 'smart_search.assetId');
      const page = { skip: (pagination.page - 1) * pagination.size, take: pagination.size };
      const ids = options.cutOff
        ? await searchNearestByText(trx, joined(), options.embedding, page, options.embeddingModel)
        : await searchNearest(trx, joined(), options.embedding, page);
      const items =
        ids.length === 0
          ? []
          : inOrder(ids, await joined().select(columns.searchAsset).where('asset.id', 'in', ids).execute());
      return paginationHelper(items, pagination.size);
    });
  }

  @GenerateSql({
    params: [DummyValue.UUID],
  })
  async getEmbedding(assetId: string) {
    return this.db.selectFrom('smart_search').selectAll().where('assetId', '=', assetId).executeTakeFirst();
  }

  @GenerateSql({
    params: [
      {
        userIds: [DummyValue.UUID],
        embedding: DummyValue.VECTOR,
        numResults: 10,
        maxDistance: 0.6,
      },
    ],
  })
  searchFaces({ clusterGroupId, embedding, numResults, maxDistance, hasPerson, minBirthDate }: FaceEmbeddingSearch) {
    if (!z.int().min(1).max(1000).safeParse(numResults).success) {
      throw new Error(`Invalid value for 'numResults': ${numResults}`);
    }

    return this.db.transaction().execute(async (trx) => {
      await setVectorSearch(trx, VectorIndex.Face, numResults);
      return await trx
        .with('cte', (qb) =>
          qb
            .selectFrom('asset_face')
            .innerJoin('asset', 'asset.id', 'asset_face.assetId')
            .innerJoin('face_search', 'face_search.faceId', 'asset_face.id')
            .select([
              'asset_face.id',
              'asset_face.personGroupId',
              sql<number>`face_search.embedding <=> ${embedding}`.as('distance'),
            ])
            .where('asset.ownerId', 'in', (eb) =>
              eb.selectFrom('user').select('user.id').where('user.clusterGroupId', '=', clusterGroupId),
            )
            .where('asset.deletedAt', 'is', null)
            .$if(!!hasPerson, (qb) => qb.where('asset_face.personGroupId', 'is not', null))
            .$if(!!minBirthDate, (qb) =>
              qb.where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom('person')
                      .select('person.personGroupId')
                      .whereRef('person.personGroupId', '=', 'asset_face.personGroupId')
                      .where('person.birthDate', '>', minBirthDate!),
                  ),
                ),
              ),
            )
            .orderBy('distance')
            .limit(numResults),
        )
        .selectFrom('cte')
        .selectAll()
        .where('cte.distance', '<=', maxDistance)
        // nearest first: the index may give them slightly out of order (relaxed, see setVectorSearch)
        .orderBy(sql`cte.distance + 0`)
        .execute();
    });
  }

  @GenerateSql({ params: [DummyValue.STRING] })
  searchPlaces(placeName: string) {
    return this.db
      .selectFrom('geodata_places')
      .selectAll()
      .where(
        () =>
          // kysely doesn't support trigram %>> or <->>> operators
          sql`
            f_unaccent(name) %>> f_unaccent(${placeName}) or
            f_unaccent("admin2Name") %>> f_unaccent(${placeName}) or
            f_unaccent("admin1Name") %>> f_unaccent(${placeName}) or
            f_unaccent("alternateNames") %>> f_unaccent(${placeName})
          `,
      )
      .orderBy(
        sql`
          coalesce(f_unaccent(name) <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("admin2Name") <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("admin1Name") <->>> f_unaccent(${placeName}), 0.1) +
          coalesce(f_unaccent("alternateNames") <->>> f_unaccent(${placeName}), 0.1)
        `,
      )
      .limit(20)
      .execute();
  }

  @GenerateSql({ params: [[DummyValue.UUID]] })
  getAssetsByCity(userIds: string[]) {
    return this.db
      .withRecursive('cte', (qb) => {
        const base = qb
          .selectFrom('asset_exif')
          .select(['city', 'assetId'])
          .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
          .where('asset.ownerId', '=', anyUuid(userIds))
          .where('asset.visibility', '=', AssetVisibility.Timeline)
          .where('asset.type', '=', AssetType.Image)
          .where('asset.deletedAt', 'is', null)
          .orderBy('city')
          .limit(1);

        const recursive = qb
          .selectFrom('cte')
          .select(['l.city', 'l.assetId'])
          .innerJoinLateral(
            (qb) =>
              qb
                .selectFrom('asset_exif')
                .select(['city', 'assetId'])
                .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
                .where('asset.ownerId', '=', anyUuid(userIds))
                .where('asset.visibility', '=', AssetVisibility.Timeline)
                .where('asset.type', '=', AssetType.Image)
                .where('asset.deletedAt', 'is', null)
                .whereRef('asset_exif.city', '>', 'cte.city')
                .orderBy('city')
                .limit(1)
                .as('l'),
            (join) => join.onTrue(),
          );

        return sql<{ city: string; assetId: string }>`(${base} union all ${recursive})`;
      })
      .selectFrom('asset')
      .innerJoin('asset_exif', 'asset.id', 'asset_exif.assetId')
      .innerJoin('cte', 'asset.id', 'cte.assetId')
      .select(columns.searchAsset)
      .select((eb) =>
        eb
          .fn('to_jsonb', [eb.table('asset_exif')])
          .$castTo<ShallowDehydrateObject<Selectable<AssetExifTable>>>()
          .as('exifInfo'),
      )
      .orderBy('asset_exif.city')
      .execute();
  }

  /** The embedding of a photo, its bias worked out again (against the bank of `model`, if made yet) */
  async upsert(assetId: string, embedding: string, model?: string): Promise<void> {
    await this.db
      .insertInto('smart_search')
      .values({ assetId, embedding, bias: null, categories: null, sureCategories: null })
      .onConflict((oc) =>
        oc.column('assetId').doUpdateSet((eb) => ({
          embedding: eb.ref('excluded.embedding'),
          bias: null,
          categories: null,
          sureCategories: null,
        })),
      )
      .execute();
    if (!model) {
      return;
    }
    await this.setBias(model, [assetId]);
    const categories = getPhotoCategories(model, embedding);
    if (categories) {
      await this.setCategories([{ assetId, ...categories }]);
    }
  }

  /** Photos whose categories are not worked out yet, with their embeddings, `limit` of them */
  @GenerateSql({ params: [500] })
  getWithoutCategories(limit: number): Promise<Array<{ assetId: string; embedding: string }>> {
    return this.db
      .selectFrom('smart_search')
      .select(['assetId', 'embedding'])
      .where('categories', 'is', null)
      .limit(limit)
      .execute();
  }

  /** The categories of photos (see getPhotoCategories) */
  async setCategories(rows: Array<{ assetId: string; categories: string[]; sureCategories: string[] }>): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    await sql`
      update smart_search s set categories = v.categories, "sureCategories" = v.sure
      from jsonb_to_recordset(${JSON.stringify(rows.map(({ assetId, categories, sureCategories }) => ({ id: assetId, categories, sure: sureCategories })))}::text::jsonb)
        as v(id uuid, categories varchar[], sure varchar[])
      where s."assetId" = v.id
    `.execute(this.db);
  }

  /** Forgets the categories of every photo, told from another model's embeddings */
  async clearCategories(): Promise<void> {
    await this.db.updateTable('smart_search').set({ categories: null, sureCategories: null }).execute();
  }

  /**
  The categories of the photos of `userIds` in their timeline, as listed (LISTED_MINIMUM photos of it, one of them
  surely of it): how many, and the latest of those surely of it, for a cover
  */
  @GenerateSql({ params: [[DummyValue.UUID]] })
  async getCategories(userIds: string[]): Promise<Array<{ category: string; count: number; assetId: string }>> {
    const { rows } = await sql<{ category: string; count: number; assetId: string }>`
      select c.category, count(*)::int as count,
        (array_agg(asset.id order by asset."fileCreatedAt" desc) filter (where c.category = any(s."sureCategories")))[1]
          as "assetId"
      from smart_search s
      inner join asset on asset.id = s."assetId"
      cross join lateral unnest(s.categories) as c(category)
      -- (the photos of a category first: rather than a scan of every photo, twice as fast on 270,000 of them)
      where cardinality(s.categories) > 0
        and asset."ownerId" = any(${userIds}::uuid[])
        and asset.visibility = ${AssetVisibility.Timeline}
        and asset."deletedAt" is null
      group by c.category
      having count(*) >= ${LISTED_MINIMUM} and bool_or(c.category = any(s."sureCategories"))
      order by count(*) desc
    `.execute(this.db);
    return rows;
  }

  /** The words of the bank (see SMART_SEARCH_BANK) whose embeddings by `model` are kept */
  @GenerateSql({ params: [DummyValue.STRING] })
  async getBankWords(model: string): Promise<string[]> {
    const rows = await this.db.selectFrom('smart_search_bank').select('word').where('model', '=', model).execute();
    return rows.map(({ word }) => word);
  }

  async addBankWord(model: string, word: string, embedding: string): Promise<void> {
    await this.db
      .insertInto('smart_search_bank')
      .values({ model, word, embedding })
      .onConflict((oc) =>
        oc.columns(['model', 'word']).doUpdateSet((eb) => ({ embedding: eb.ref('excluded.embedding') })),
      )
      .execute();
  }

  /** Photos whose bias is not worked out yet, `limit` of them */
  @GenerateSql({ params: [1000] })
  async getWithoutBias(limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom('smart_search')
      .select('assetId')
      .where('bias', 'is', null)
      .limit(limit)
      .execute();
    return rows.map(({ assetId }) => assetId);
  }

  /**
  Works out the bias of `assetIds`: the mean similarity to the SMART_SEARCH_DEBIAS.neighbours nearest words of the bank
  of `model` (left null while it has none)
  */
  @GenerateSql({ params: [DummyValue.STRING, [DummyValue.UUID]] })
  async setBias(model: string, assetIds: string[]): Promise<void> {
    await sql`
      update smart_search s set bias = (
        select avg(similarity) from (
          select 1 - (s.embedding <=> b.embedding) as similarity from smart_search_bank b where b.model = ${model}
          order by similarity desc limit ${SMART_SEARCH_DEBIAS.neighbours}
        ) nearest
      )
      where s."assetId" = any(${assetIds}::uuid[])
    `.execute(this.db);
  }

  /** Forgets the bias of every photo, worked out against another model's bank (its embeddings changed) */
  async clearBias(): Promise<void> {
    await this.db.updateTable('smart_search').set({ bias: null }).execute();
  }

  /**
  The photos of a search by text in every way (see SearchService.searchAll), as one list paged by `pagination`, in
  sections: those that contain the text (textMatch), best first; those that match it by smart search by `embedding`
  (if given: within its line) and are not among them; then, `lessRelevant`, those whose text matches only in part and
  the rest of smart search, beyond its line. With the sections of the page, and whether less relevant photos follow
  the last page (of a search without them)
  */
  @GenerateSql({
    params: [
      { page: 1, size: 100 },
      { text: DummyValue.STRING, embedding: DummyValue.VECTOR, userIds: [DummyValue.UUID], visibility: 'not-locked' },
    ],
  })
  searchAll(pagination: SearchPaginationOptions, options: AllSearchOptions) {
    if (!z.int().min(1).max(1000).safeParse(pagination.size).success) {
      throw new Error(`Invalid value for 'size': ${pagination.size}`);
    }
    const { matches, contains, rank } = textMatch(options.text);

    // the ids by the filters alone (the columns of the assets, as their EXIF, once they are found)
    const filtered = (trx: Kysely<DB>) => searchAssetBuilderLegacy(trx, { ...options, withExif: false });

    return this.db.transaction().execute(async (trx) => {
      const line = options.embedding
        ? await getSmartSearchLine(trx, options.embedding, options.embeddingModel)
        : undefined;
      const visual = (side: { beyond?: boolean; excluded?: RawBuilder<SqlBool> }) =>
        nearestByText(
          trx,
          filtered(trx).innerJoin('smart_search', 'asset.id', 'smart_search.assetId'),
          options.embedding!,
          line!,
          side,
        );
      // (a photo that matches by smart search, for those whose text matches in part: in the section of the first)
      const matching = line
        ? sql<SqlBool>`exists (
            select from smart_search
            where smart_search."assetId" = asset.id
              and ${debiased(options.embedding!, line.meanBias)} <= ${line.maxDistance}
          )`
        : sql<SqlBool>`false`;
      const partly = sql<SqlBool>`(${matches} and not ${contains} and not ${matching})`;
      const byText = (condition: RawBuilder<SqlBool>): Section => ({
        count: async () => {
          const { count } = await filtered(trx)
            .where(condition)
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .executeTakeFirstOrThrow();
          return Number(count);
        },
        ids: async ({ skip, take }) => {
          const rows = await filtered(trx)
            .where(condition)
            .select('asset.id')
            .orderBy(rank, 'desc')
            .orderBy('asset.fileCreatedAt', 'desc')
            .orderBy('asset.id')
            .limit(take)
            .offset(skip)
            .execute();
          return rows.map(({ id }) => id);
        },
      });
      const byEmbedding = (side: { beyond?: boolean; excluded?: RawBuilder<SqlBool> }): Section => ({
        count: async () => {
          const { count } = await visual(side)
            .select((eb) => eb.fn.countAll<number>().as('count'))
            .executeTakeFirstOrThrow();
          return Number(count);
        },
        ids: (page) => idsOf(visual(side), page),
      });

      const sections: Array<[SearchMatch, Section]> = [[SearchMatch.Text, byText(contains)]];
      if (line) {
        sections.push([SearchMatch.Visual, byEmbedding({ excluded: contains })]);
      }
      const lessRelevant: Array<[SearchMatch, Section]> = [[SearchMatch.PartialText, byText(partly)]];
      if (line) {
        lessRelevant.push([SearchMatch.LessVisual, byEmbedding({ beyond: true, excluded: matches })]);
      }
      if (options.lessRelevant) {
        sections.push(...lessRelevant);
      }

      const { pages, hasNextPage } = await pageOf(sections, {
        skip: (pagination.page - 1) * pagination.size,
        take: pagination.size,
      });
      // (on the last page: whether there are any to ask for)
      let moreLessRelevant = false;
      if (!options.lessRelevant && !hasNextPage) {
        for (const [, section] of lessRelevant) {
          const [first] = await section.ids({ skip: 0, take: 1 });
          if (first) {
            moreLessRelevant = true;
            break;
          }
        }
      }

      const ids = pages.flatMap(({ ids }) => ids);
      const items =
        ids.length === 0
          ? []
          : inOrder(
              ids,
              await searchAssetBuilderLegacy(trx, options)
                .select(columns.searchAsset)
                .where('asset.id', 'in', ids)
                .execute(),
            );
      return {
        items,
        hasNextPage,
        sections: pages.map(({ match, ids }) => ({ match, count: ids.length })),
        lessRelevant: moreLessRelevant,
      };
    });
  }

  async getCountries(userIds: string[]): Promise<string[]> {
    const res = await this.getExifField('country', userIds).execute();
    return res.map((row) => row.country!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getStates(userIds: string[], { country }: GetStatesOptions): Promise<string[]> {
    const res = await this.getExifField('state', userIds)
      .$if(!!country, (qb) => qb.where('country', '=', country!))
      .execute();

    return res.map((row) => row.state!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCities(userIds: string[], { country, state }: GetCitiesOptions): Promise<string[]> {
    const res = await this.getExifField('city', userIds)
      .$if(!!country, (qb) => qb.where('country', '=', country!))
      .$if(!!state, (qb) => qb.where('state', '=', state!))
      .execute();

    return res.map((row) => row.city!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraMakes(userIds: string[], { model, lensModel }: GetCameraMakesOptions): Promise<string[]> {
    const res = await this.getExifField('make', userIds)
      .$if(!!model, (qb) => qb.where('model', '=', model!))
      .$if(!!lensModel, (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();

    return res.map((row) => row.make!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING, DummyValue.STRING] })
  async getCameraModels(userIds: string[], { make, lensModel }: GetCameraModelsOptions): Promise<string[]> {
    const res = await this.getExifField('model', userIds)
      .$if(!!make, (qb) => qb.where('make', '=', make!))
      .$if(!!lensModel, (qb) => qb.where('lensModel', '=', lensModel!))
      .execute();

    return res.map((row) => row.model!);
  }

  @GenerateSql({ params: [[DummyValue.UUID], DummyValue.STRING] })
  async getCameraLensModels(userIds: string[], { make, model }: GetCameraLensModelsOptions): Promise<string[]> {
    const res = await this.getExifField('lensModel', userIds)
      .$if(!!make, (qb) => qb.where('make', '=', make!))
      .$if(!!model, (qb) => qb.where('model', '=', model!))
      .execute();

    return res.map((row) => row.lensModel!);
  }

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchMetadataV3Examples)
  async searchMetadataV3(pagination: PaginationOptions, options: AssetSearchBuilderV3Options, scope: AssetSearchScope) {
    const items = await withSearchOrder(searchAssetBuilder(this.db, options, scope), options.order)
      .select(columns.searchAsset)
      .limit(pagination.take + 1)
      .offset(pagination.skip ?? 0)
      .execute();
    return paginationHelper(items, pagination.take);
  }

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchRandomV3Examples)
  searchRandomV3(
    size: number,
    options: Omit<AssetSearchBuilderV3Options, 'order'>,
    scope: AssetSearchScope,
  ): Promise<MapAsset[]> {
    return searchAssetBuilder(this.db, options, scope)
      .select(columns.searchAsset)
      .orderBy(sql`random()`)
      .limit(size)
      .execute();
  }

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchSmartV3Examples)
  searchSmartV3(
    pagination: PaginationOptions,
    options: Omit<AssetSearchBuilderV3Options, 'order'> & {
      embedding: string;
      cutOff?: boolean;
      embeddingModel?: string;
    },
    scope: AssetSearchScope,
  ) {
    return this.db.transaction().execute(async (trx) => {
      if (!options.cutOff) {
        await setVectorSearch(trx, VectorIndex.Clip, (pagination.skip ?? 0) + pagination.take + 1, { exact: true });
      }
      const joined = () =>
        searchAssetBuilder(trx, options, scope).innerJoin('smart_search', 'asset.id', 'smart_search.assetId');
      const page = { skip: pagination.skip ?? 0, take: pagination.take };
      const ids = options.cutOff
        ? await searchNearestByText(trx, joined(), options.embedding, page, options.embeddingModel)
        : await searchNearest(trx, joined(), options.embedding, page);
      const items =
        ids.length === 0
          ? []
          : inOrder(ids, await joined().select(columns.searchAsset).where('asset.id', 'in', ids).execute());
      return paginationHelper(items, pagination.take);
    });
  }

  // TODO(v4): drop the V3 suffix once the legacy methods are removed
  @GenerateSql(...searchStatisticsV3Examples)
  searchStatisticsV3(options: AssetSearchBuilderV3Options, scope: AssetSearchScope) {
    return searchAssetBuilder(this.db, options, scope)
      .select((qb) => qb.fn.countAll<number>().as('total'))
      .executeTakeFirstOrThrow();
  }

  private getExifField(field: 'city' | 'state' | 'country' | 'make' | 'model' | 'lensModel', userIds: string[]) {
    return this.db
      .selectFrom('asset_exif')
      .select(field)
      .distinctOn(field)
      .innerJoin('asset', 'asset.id', 'asset_exif.assetId')
      .where('ownerId', '=', anyUuid(userIds))
      .where('visibility', '=', AssetVisibility.Timeline)
      .where('deletedAt', 'is', null)
      .where(field, 'is not', null)
      .where(field, '!=', '');
  }
}
