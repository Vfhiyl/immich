import { Kysely, sql } from 'kysely';
import { AssetVisibility, VectorIndex } from 'src/enum.js';
import { setVectorSearch } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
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
const setup = async (photos: number) => {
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
        ids
          .slice(start, start + 1000)
          .map(({ id }, index) => ({ assetId: id, embedding: embedding(start + index + 1) })),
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
});
