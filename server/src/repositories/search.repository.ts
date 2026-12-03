import { Injectable } from '@nestjs/common';
import {
  sql,
  type Kysely,
  type OrderByDirection,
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
    /** Only the photos far more similar than most (a query by text, see SMART_SEARCH_CUTOFF) */
    cutOff?: boolean;
  };

export type AllSearchOptions = Omit<SmartSearchOptions, 'embedding' | 'cutOff'> & {
  /** the text to find in photos, their file names and descriptions */
  text: string;
  /** the embedding of the text, to find the photos it describes (none: only those with the text) */
  embedding?: string;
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
How many photos a search by text shows: those whose similarity to the query is SMART_SEARCH_CUTOFF.deviations standard
deviations above its mean over a sample of the library (most photos have nothing to do with a query, and the ones
that do stand out of them). A rule on the scores of each query itself: which similarity makes a photo relevant
shifts from query to query, language and model, while this did not. Measured (misc/measure/search-cutoff.py, COCO
val2017, 80 kinds of objects in English and Chinese): 3 is best by F1 for ViT-B-32 and SigLIP2, in both languages,
on 1,000 and 5,000 photos; an absolute floor added nothing (cos-design/research/smart-search-cutoff.md). None
shown when none stands out: no photos unrelated to the query to fill a page (as a minimum of 20 did)
*/
export const SMART_SEARCH_CUTOFF = { deviations: 3, sample: 2000 };

/**
Photos that come up for any query ("hubs": cards of a big word scored about 3 deviations above the mean for almost
any short Chinese query) are lowered by how similar they are to queries in general: s' = s - weight * bias, with
bias the mean similarity to the `neighbours` nearest words of a fixed bank (Nearest Neighbor Normalization, EMNLP
2024; see SmartSearchTable.bias). Measured (misc/measure/search-hubs.py, cards of big words added to COCO): with
weight 1.25 and 128 words, a card passed the cut-off for 1% of Chinese queries rather than 88% (SigLIP2), and F1 rose
from 0.43 to 0.54 in Chinese, 0.51 to 0.54 in English (ViT-B-32). The nearest by the vector index are ranked again,
`candidates` of them at first (see searchNearestByText)
*/
export const SMART_SEARCH_DEBIAS = { weight: 1.25, neighbours: 128, candidates: 1000 };

/** The distance of a photo to a query once its bias is taken off (photos without one yet: the mean bias) */
const debiased = (embedding: string, meanBias: number) =>
  sql<number>`(smart_search.embedding <=> ${embedding}) + ${SMART_SEARCH_DEBIAS.weight} * coalesce(smart_search.bias, ${meanBias})`;

/**
The largest (debiased) distance of a search by text, from the mean and spread of its distances over the library, and
the mean and least bias: the whole
library when it is not much larger than the sample (or unknown), else a sample of its rows at random, not of its
pages (SYSTEM) cut by a LIMIT, which takes the rows first on the disk (a reported library of 4,426 photos showed up to
44% more photos than by all of them)
*/
const getSmartSearchCutOff = async (trx: Kysely<DB>, embedding: string) => {
  const { sample, deviations } = SMART_SEARCH_CUTOFF;
  const { rows: tables } = await sql<{ rows: number; meanBias: number | null; minBias: number | null }>`
    select reltuples as rows, biases."meanBias", biases."minBias"
    from pg_class, (select avg(bias) as "meanBias", min(bias) as "minBias" from smart_search) biases
    where oid = 'smart_search'::regclass
  `.execute(trx);
  const library = Number(tables[0]?.rows ?? -1);
  const meanBias = Number(tables[0]?.meanBias ?? 0);
  const minBias = Math.min(Number(tables[0]?.minBias ?? 0), meanBias);
  const share = library > sample * 1.5 ? (100 * sample) / library : undefined;
  const { rows } = await sql<{ mean: number | null; deviation: number | null }>`
    select avg(${debiased(embedding, meanBias)}) as mean, stddev_pop(${debiased(embedding, meanBias)}) as deviation
    from smart_search ${share === undefined ? sql`` : sql`tablesample bernoulli (${sql.lit(share)}) repeatable (0)`}
  `.execute(trx);
  const [{ mean, deviation }] = rows;
  if (mean === null || deviation === null) {
    return;
  }
  return { maxDistance: Number(mean) - deviations * Number(deviation), meanBias, minBias };
};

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
The ids of the photos of a search by text, as searchNearest, those within the cut-off by their debiased distance, in
its order. A photo's debiased distance is at least its distance + weight * the least bias, so every photo within the
cut-off is among the nearest by the index up to that distance: SMART_SEARCH_DEBIAS.candidates of them are taken, twice
as many while the farthest is not past it, the same photos whichever the page. Without a distance filter in the query
(see searchNearest), and put in order here
*/
const searchNearestByText = async (
  trx: Kysely<DB>,
  search: SelectQueryBuilder<DB, 'asset' | 'smart_search', object>,
  embedding: string,
  { skip, take }: { skip: number; take: number },
) => {
  const cutOff = await getSmartSearchCutOff(trx, embedding);
  if (!cutOff) {
    return [];
  }
  const { maxDistance, meanBias, minBias } = cutOff;
  const farthest = maxDistance - SMART_SEARCH_DEBIAS.weight * minBias;
  for (let limit = SMART_SEARCH_DEBIAS.candidates; ; limit *= 2) {
    const rows = await search
      .select([
        'asset.id as id',
        sql<number>`smart_search.embedding <=> ${embedding}`.as('distance'),
        debiased(embedding, meanBias).as('debiased'),
      ])
      .orderBy(sql`smart_search.embedding <=> ${embedding}`)
      .limit(limit)
      .execute();
    if (rows.length === limit && rows.every(({ distance }) => distance <= farthest)) {
      continue;
    }
    return rows
      .filter(({ debiased }) => debiased <= maxDistance)
      .toSorted((a, b) => a.debiased - b.debiased || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(skip, skip + take + 1)
      .map(({ id }) => id as string);
  }
};

/**
Whether a photo's text matches `text`, and how well (1 for the words as they are, else their similarity to the text of
the photo, 0 to 1): the text in the photo (OCR, by words: as the search of text in photos), its file name or its
description (the text in them: as their searches)
*/
const textMatch = (text: string) => {
  const words = tokenizeForSearch(text).join(' ');
  const like = sql`'%' || f_unaccent(${text}) || '%'`;
  return {
    matches: sql<SqlBool>`(
      f_unaccent(asset."originalFileName") ilike ${like}
      or exists (select from asset_exif e where e."assetId" = asset.id and f_unaccent(e.description) ilike ${like})
      or exists (select from ocr_search o where o."assetId" = asset.id and f_unaccent(o.text) %>> f_unaccent(${words}))
    )`,
    rank: sql<number>`greatest(
      (f_unaccent(asset."originalFileName") ilike ${like})::int,
      (select (f_unaccent(e.description) ilike ${like})::int from asset_exif e where e."assetId" = asset.id),
      (select strict_word_similarity(f_unaccent(${words}), f_unaccent(o.text)) from ocr_search o where o."assetId" = asset.id)
    )`,
  };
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
      const rows = pagination.page * pagination.size + 1;
      await setVectorSearch(
        trx,
        VectorIndex.Clip,
        options.cutOff ? Math.max(rows, SMART_SEARCH_DEBIAS.candidates) : rows,
        {
          exact: true,
        },
      );
      const joined = () =>
        searchAssetBuilderLegacy(trx, options).innerJoin('smart_search', 'asset.id', 'smart_search.assetId');
      const ids = await (options.cutOff ? searchNearestByText : searchNearest)(trx, joined(), options.embedding, {
        skip: (pagination.page - 1) * pagination.size,
        take: pagination.size,
      });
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
  The photos of a search by text in every way (see SearchService.searchAll): those whose text matches (textMatch),
  best first, then those within the cut-off of smart search by `embedding` (if given) that are not among them, as one
  list paged by `pagination`, with the sections of the page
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
    const skip = (pagination.page - 1) * pagination.size;
    const take = pagination.size;
    const { matches, rank } = textMatch(options.text);

    // the ids by the filters alone (the columns of the assets, as their EXIF, once they are found)
    const filtered = (trx: Kysely<DB>) => searchAssetBuilderLegacy(trx, { ...options, withExif: false });

    return this.db.transaction().execute(async (trx) => {
      const { count } = await filtered(trx)
        .where(matches)
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .executeTakeFirstOrThrow();
      const texts = Number(count);
      const textIds =
        skip < texts
          ? await filtered(trx)
              .where(matches)
              .select('asset.id')
              .orderBy(rank, 'desc')
              .orderBy('asset.fileCreatedAt', 'desc')
              .orderBy('asset.id')
              .limit(take)
              .offset(skip)
              .execute()
          : [];
      let hasNextPage = skip + take < texts;
      let visualIds: string[] = [];
      if (options.embedding && !hasNextPage) {
        const visualTake = take - textIds.length;
        await setVectorSearch(trx, VectorIndex.Clip, SMART_SEARCH_DEBIAS.candidates, { exact: true });
        const ids = await searchNearestByText(
          trx,
          filtered(trx)
            .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
            .where((eb) => eb.not(matches)),
          options.embedding,
          { skip: Math.max(0, skip - texts), take: visualTake },
        );
        hasNextPage = ids.length > visualTake;
        visualIds = ids.slice(0, visualTake);
      }

      const ids = [...textIds.map(({ id }) => id), ...visualIds];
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
      const sections = [
        { match: SearchMatch.Text, count: textIds.length },
        { match: SearchMatch.Visual, count: visualIds.length },
      ].filter(({ count }) => count > 0);
      return { items, hasNextPage, sections };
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
    options: Omit<AssetSearchBuilderV3Options, 'order'> & { embedding: string; cutOff?: boolean },
    scope: AssetSearchScope,
  ) {
    return this.db.transaction().execute(async (trx) => {
      const rows = (pagination.skip ?? 0) + pagination.take + 1;
      await setVectorSearch(
        trx,
        VectorIndex.Clip,
        options.cutOff ? Math.max(rows, SMART_SEARCH_DEBIAS.candidates) : rows,
        {
          exact: true,
        },
      );
      const joined = () =>
        searchAssetBuilder(trx, options, scope).innerJoin('smart_search', 'asset.id', 'smart_search.assetId');
      const ids = await (options.cutOff ? searchNearestByText : searchNearest)(trx, joined(), options.embedding, {
        skip: pagination.skip ?? 0,
        take: pagination.take,
      });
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
