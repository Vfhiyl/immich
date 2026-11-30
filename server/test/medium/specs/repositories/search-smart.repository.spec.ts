import { Kysely, sql } from 'kysely';
import { AssetVisibility, VectorIndex } from 'src/enum.js';
import { setVectorSearch } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SMART_SEARCH_CUTOFF, SearchRepository } from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getTestKyselyDB } from 'test/utils.js';

const DIMENSIONS = 512;
/** A unit vector, the same for the same seed */
const embedding = (seed: number) => {
  let state = seed;
  const values = Array.from({ length: DIMENSIONS }, () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648 - 0.5;
  });
  const norm = Math.hypot(...values);
  return `[${values.map((value) => value / norm).join(',')}]`;
};

/** A library of `photos` photos with embeddings, made in bulk from one (as the reporter's, 4,426) */
const setup = async (photos: number, embeddingOf: (index: number) => string = (index) => embedding(index + 1)) => {
  const db: Kysely<DB> = await getTestKyselyDB();
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const { asset } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Timeline });
  await ctx.newExif({ assetId: asset.id, make: 'Canon' });
  await sql`
    insert into asset
    select (jsonb_populate_record(null::asset, to_jsonb(template) || jsonb_build_object(
      'id', gen_random_uuid(),
      'checksum', '\\x' || md5(n::text),
      'deviceAssetId', 'photo-' || n,
      'originalPath', '/photos/' || n || '.jpg'
    ))).*
    from asset template, generate_series(2, ${photos}) n
    where template.id = ${asset.id}
  `.execute(db);
  await sql`
    insert into asset_exif
    select (jsonb_populate_record(null::asset_exif, to_jsonb(template) || jsonb_build_object('assetId', other.id))).*
    from asset_exif template, asset other
    where template."assetId" = ${asset.id} and other.id <> ${asset.id}
  `.execute(db);
  const ids = await db.selectFrom('asset').select('id').orderBy('id').execute();
  // the index built once, after the rows (faster than with each)
  const { rows } = await sql<{ definition: string }>`
    select indexdef as definition from pg_indexes where tablename = 'smart_search' and indexname = 'clip_index'
  `.execute(db);
  await sql`drop index clip_index`.execute(db);
  for (let start = 0; start < ids.length; start += 1000) {
    await db
      .insertInto('smart_search')
      .values(
        ids.slice(start, start + 1000).map(({ id }, index) => ({ assetId: id, embedding: embeddingOf(start + index) })),
      )
      .execute();
  }
  await sql`set maintenance_work_mem = '256MB'`.execute(db);
  await sql.raw(rows[0].definition).execute(db);
  await sql`analyze`.execute(db);
  return { db, user, sut: new SearchRepository(db) };
};

// what the index gives at once (pgvector's hnsw.ef_search, 40 by default): the query below scans the index
// (with the index preferred, as the planner does on larger libraries and later versions of pgvector)
const nearest = async (db: Kysely<DB>, { preferIndex = true } = {}) => {
  if (preferIndex) {
    await sql`set local enable_seqscan = off`.execute(db);
  }
  return sql<{ assetId: string }>`
    select "assetId" from smart_search order by embedding <=> ${embedding(9999)}::vector limit 250
  `.execute(db);
};

// a query, and 30 photos about it among 2,000 that are not (random directions: about as far as any)
const QUERY = 424_242;
const near = (seed: number) => {
  const query = JSON.parse(embedding(QUERY)) as number[];
  const noise = JSON.parse(embedding(seed)) as number[];
  const mixed = query.map((value, index) => value + 0.8 * noise[index]);
  const norm = Math.hypot(...mixed);
  return `[${mixed.map((value) => value / norm).join(',')}]`;
};
const search = (sut: SearchRepository, userId: string, query: string, cutOff: boolean) =>
  sut.searchSmart(
    { page: 1, size: 250 },
    { userIds: [userId], embedding: query, visibility: AssetVisibility.Timeline, withExif: true, cutOff },
  );

describe('searches by vector', () => {
  it('should get all the rows a search asks for, not those the vector index gives at once', async () => {
    const { db } = await setup(1000);

    // as the searches were (the index gives 40)
    const before = await db.transaction().execute((trx) => nearest(trx));
    expect(before.rows.length).toBeLessThan(250);

    // as the duplicates and faces search: the index, with candidates for the rows
    const indexed = await db.transaction().execute(async (trx) => {
      await setVectorSearch(trx, VectorIndex.Clip, 250);
      return nearest(trx);
    });
    expect(indexed.rows).toHaveLength(250);

    // as smart search: every vector, in order, when the index cannot be scanned on (pgvector before 0.8.0)
    const exact = await db.transaction().execute(async (trx) => {
      await setVectorSearch(trx, VectorIndex.Clip, 250, { exact: true });
      return nearest(trx, { preferIndex: false });
    });
    expect(exact.rows).toHaveLength(250);
    // the nearest 250, as every distance tells
    const all = await sql<{ assetId: string; distance: number }>`
      select "assetId", embedding <=> ${embedding(9999)}::vector as distance from smart_search
    `.execute(db);
    const truth = all.rows.toSorted((a, b) => a.distance - b.distance).slice(0, 250);
    expect(exact.rows.map(({ assetId }) => assetId)).toEqual(truth.map(({ assetId }) => assetId));
  }, 180_000);
});

describe('smart search', () => {
  it('should fill the first page when more photos match than the vector index searches at once', async () => {
    const { user, sut } = await setup(5000);
    const page = await sut.searchSmart(
      { page: 1, size: 250 },
      { userIds: [user.id], embedding: embedding(9999), visibility: AssetVisibility.Timeline, withExif: true },
    );

    expect(page.items).toHaveLength(250);
    expect(page.hasNextPage).toBe(true);
  }, 180_000);

  describe('cut off for a search by text', () => {
    it('should show the photos far more similar than most, and no page after them', async () => {
      const { user, sut } = await setup(2030, (index) => (index < 30 ? near(index + 1) : embedding(index + 1000)));

      const page = await search(sut, user.id, embedding(QUERY), true);

      expect(page.items.length).toBeGreaterThanOrEqual(30);
      expect(page.items.length).toBeLessThan(60);
      expect(page.hasNextPage).toBe(false);

      // a photo searches for its nearest, as many as there are
      const byPhoto = await search(sut, user.id, embedding(QUERY), false);
      expect(byPhoto.items).toHaveLength(250);
      expect(byPhoto.hasNextPage).toBe(true);
    }, 180_000);

    it('should show the same photos page by page as at once, whatever the size of a page', async () => {
      const { user, sut } = await setup(2030, (index) => (index < 30 ? near(index + 1) : embedding(index + 1000)));
      const byPage = async (size: number) => {
        const ids: string[] = [];
        for (let page = 1; ; page++) {
          const result = await sut.searchSmart(
            { page, size },
            { userIds: [user.id], embedding: embedding(QUERY), visibility: AssetVisibility.Timeline, cutOff: true },
          );
          ids.push(...result.items.map(({ id }) => id));
          if (!result.hasNextPage) {
            return ids;
          }
        }
      };

      const atOnce = await byPage(250);
      expect(await byPage(10)).toEqual(atOnce);
      expect(await byPage(7)).toEqual(atOnce);
      expect(new Set(atOnce).size).toBe(atOnce.length);
    }, 180_000);

    it('should take the spread of a large library from a random sample of it', async () => {
      const { user, sut } = await setup(2030, (index) => (index < 30 ? near(index + 1) : embedding(index + 1000)));
      const sample = SMART_SEARCH_CUTOFF.sample;
      SMART_SEARCH_CUTOFF.sample = 300;
      try {
        const page = await search(sut, user.id, embedding(QUERY), true);
        expect(page.items.length).toBeGreaterThanOrEqual(30);
        expect(page.items.length).toBeLessThan(60);
      } finally {
        SMART_SEARCH_CUTOFF.sample = sample;
      }
    }, 180_000);

    it('should still show the nearest few of a text no photo is about', async () => {
      const { user, sut } = await setup(2000, (index) => embedding(index + 1000));

      const page = await search(sut, user.id, embedding(QUERY), true);

      expect(page.items).toHaveLength(SMART_SEARCH_CUTOFF.minimum);
      expect(page.hasNextPage).toBe(false);
    }, 180_000);
  });
});
