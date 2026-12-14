import { Kysely, sql } from 'kysely';
import { AssetVisibility, SearchMatch, VectorIndex } from 'src/enum.js';
import { setVectorSearch } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SMART_SEARCH_LINES, SMART_SEARCH_MIXTURE, SearchRepository } from 'src/repositories/search.repository.js';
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
const search = (sut: SearchRepository, userId: string, query: string, cutOff: boolean, embeddingModel?: string) =>
  sut.searchSmart(
    { page: 1, size: 250 },
    {
      userIds: [userId],
      embedding: query,
      visibility: AssetVisibility.Timeline,
      withExif: true,
      cutOff,
      embeddingModel,
    },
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
      const sample = SMART_SEARCH_MIXTURE.sample;
      SMART_SEARCH_MIXTURE.sample = 300;
      try {
        const page = await search(sut, user.id, embedding(QUERY), true);
        expect(page.items.length).toBeGreaterThanOrEqual(30);
        expect(page.items.length).toBeLessThan(60);
      } finally {
        SMART_SEARCH_MIXTURE.sample = sample;
      }
    }, 180_000);

    it('should show the photos a text is about by the line of its model, however many of the library they are', async () => {
      // half of the library is of the query: they do not stand out of it
      const { user, sut } = await setup(400, (index) => (index < 200 ? near(index + 1) : embedding(index + 1000)));
      SMART_SEARCH_LINES['test model'] = 0.5;
      try {
        const byLine = await search(sut, user.id, embedding(QUERY), true, 'test model');
        expect(byLine.items).toHaveLength(200);
        expect(byLine.hasNextPage).toBe(false);

        // a model not measured: those the query is not about, told apart (3 deviations above the mean of all: none)
        const byMixture = await search(sut, user.id, embedding(QUERY), true, 'another model');
        expect(byMixture.items).toHaveLength(200);
      } finally {
        delete SMART_SEARCH_LINES['test model'];
      }
    }, 180_000);

    it('should not fill a page with photos a text is not about', async () => {
      const { user, sut } = await setup(2000, (index) => embedding(index + 1000));

      const page = await search(sut, user.id, embedding(QUERY), true);

      // (a few of 2,000 at random are 3 deviations above the mean, about 0.1%)
      expect(page.items.length).toBeLessThan(10);
      expect(page.hasNextPage).toBe(false);
    }, 180_000);
  });

  describe('photos that come up for any query (hubs)', () => {
    // a bank of 8 words, and a photo about as similar to each of them as to the query (a card of a big word is to any
    // short query): 0.45 to the query, far above the line, and 0.32 to each word (0.06 once its bias is taken off)
    const BANK = Array.from({ length: 8 }, (_, index) => embedding(500_000 + index));
    const hub = () => {
      const vectors = [embedding(QUERY), ...BANK].map((vector) => JSON.parse(vector) as number[]);
      const mixed = vectors[0].map(
        (value, index) => value + 0.7 * vectors.slice(1).reduce((sum, v) => sum + v[index], 0),
      );
      const norm = Math.hypot(...mixed);
      return `[${mixed.map((value) => value / norm).join(',')}]`;
    };
    const library = (index: number) => (index < 30 ? near(index + 1) : index === 30 ? hub() : embedding(index + 1000));
    const withBias = async (db: Kysely<DB>, sut: SearchRepository) => {
      for (const [index, vector] of BANK.entries()) {
        await sut.addBankWord('model', `word ${index}`, vector);
      }
      const ids = await db.selectFrom('smart_search').select('assetId').execute();
      await sut.setBias(
        'model',
        ids.map(({ assetId }) => assetId),
      );
    };
    const hubId = async (db: Kysely<DB>) => {
      const { rows } = await sql<{ assetId: string }>`
        select "assetId" from smart_search order by embedding <=> ${hub()}::vector limit 1
      `.execute(db);
      return rows[0].assetId;
    };

    it('should take down a photo by how similar it is to the words of the bank', async () => {
      const { db, user, sut } = await setup(2031, library);
      const id = await hubId(db);

      const before = await search(sut, user.id, embedding(QUERY), true);
      expect(before.items.map((item) => item.id)).toContain(id);

      await withBias(db, sut);
      expect(await sut.getWithoutBias(10)).toEqual([]);
      const { bias } = await db
        .selectFrom('smart_search')
        .select('bias')
        .where('assetId', '=', id)
        .executeTakeFirstOrThrow();
      expect(bias).toBeCloseTo(0.32, 1);

      const after = await search(sut, user.id, embedding(QUERY), true);
      expect(after.items.map((item) => item.id)).not.toContain(id);
      expect(after.items.length).toBeGreaterThanOrEqual(30);
      expect(after.hasNextPage).toBe(false);
    }, 180_000);

    it('should work out the bias of a photo as its embedding is made, and forget it with the model', async () => {
      const { db, sut } = await setup(40, library);
      await withBias(db, sut);
      const id = await hubId(db);

      await sut.upsert(id, embedding(1));
      expect(await sut.getWithoutBias(10)).toEqual([id]);
      await sut.upsert(id, hub(), 'model');
      expect(await sut.getWithoutBias(10)).toEqual([]);
      await sut.upsert(id, hub(), 'another model');
      expect(await sut.getWithoutBias(10)).toEqual([id]);

      await sut.clearBias();
      expect(await sut.getWithoutBias(100)).toHaveLength(40);
    }, 180_000);

    it('should show the same photos page by page as at once, ranked by their debiased distance', async () => {
      const { db, user, sut } = await setup(2031, library);
      await withBias(db, sut);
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
      expect(await byPage(7)).toEqual(atOnce);
      expect(atOnce.length).toBeGreaterThanOrEqual(30);
    }, 180_000);
  });
});

// 30 photos of the query among 2,000; the text "kite" in 3 of them and in 4 others, by OCR, file name or description
const kiteLibrary = async () => {
  const { db, user, sut } = await setup(2030, (index) => (index < 30 ? near(index + 1) : embedding(index + 1000)));
  const ids = await db
    .selectFrom('smart_search')
    .select('assetId')
    .orderBy(sql`embedding <=> ${embedding(QUERY)}::vector`)
    .execute();
  const [visual0, visual1, visual2] = ids.slice(0, 3).map(({ assetId }) => assetId);
  const others = ids.slice(-4).map(({ assetId }) => assetId);
  const partly = ids.at(-5)!.assetId;
  await db
    .insertInto('ocr_search')
    .values([
      { assetId: visual0, text: 'a red kite festival' },
      { assetId: others[0], text: 'kite' },
      { assetId: others[1], text: 'shop opening hours' },
      // (only in part: "kites" for "kite")
      { assetId: partly, text: 'kites for sale' },
    ])
    .execute();
  await db
    .updateTable('asset')
    .set({ originalFileName: 'my-KITE.jpg' })
    .where('id', 'in', [visual1, others[2]])
    .execute();
  await db
    .updateTable('asset_exif')
    .set({ description: 'Flying a kite' })
    .where('assetId', 'in', [visual2, others[3]])
    .execute();
  const text = [visual0, visual1, visual2, others[0], others[2], others[3]];
  return { user, sut, text, partly };
};
const searchKite = (
  sut: SearchRepository,
  userId: string,
  page: number,
  size: number,
  { withEmbedding = true, lessRelevant = false } = {},
) =>
  sut.searchAll(
    { page, size },
    {
      userIds: [userId],
      text: 'kite',
      embedding: withEmbedding ? embedding(QUERY) : undefined,
      visibility: AssetVisibility.Timeline,
      withExif: true,
      lessRelevant,
    },
  );

describe('search in every way', () => {
  it('should show the photos with the text first, then those the text describes, apart', async () => {
    const { user, sut, text, partly } = await kiteLibrary();

    const result = await searchKite(sut, user.id, 1, 250);

    expect(result.sections[0]).toEqual({ match: SearchMatch.Text, count: 6 });
    expect(new Set(result.items.slice(0, 6).map(({ id }) => id))).toEqual(new Set(text));
    expect(result.sections[1].match).toBe(SearchMatch.Visual);
    expect(result.sections[1].count).toBeGreaterThanOrEqual(27);
    expect(result.items).toHaveLength(6 + result.sections[1].count);
    expect(new Set(result.items.map(({ id }) => id)).size).toBe(result.items.length);
    expect(result.hasNextPage).toBe(false);
    expect(result.items[0].exifInfo).toBeDefined();
    // the photo with only some of the text, and the rest of the library, on request
    expect(result.items.map(({ id }) => id)).not.toContain(partly);
    expect(result.lessRelevant).toBe(true);
  }, 180_000);

  it('should show the less relevant photos after, on request: some of the text, then the rest by smart search', async () => {
    const { user, sut, text, partly } = await kiteLibrary();

    const result = await searchKite(sut, user.id, 1, 1000, { lessRelevant: true });
    const [contains, visual, partial, rest] = result.sections;

    expect(contains).toEqual({ match: SearchMatch.Text, count: 6 });
    expect(visual.match).toBe(SearchMatch.Visual);
    expect(partial).toEqual({ match: SearchMatch.PartialText, count: 1 });
    expect(result.items[6 + visual.count].id).toBe(partly);
    expect(rest).toEqual({ match: SearchMatch.LessVisual, count: 1000 - 6 - visual.count - 1 });
    expect(new Set(result.items.slice(0, 6).map(({ id }) => id))).toEqual(new Set(text));
    expect(new Set(result.items.map(({ id }) => id)).size).toBe(1000);
    expect(result.hasNextPage).toBe(true);
    expect(result.lessRelevant).toBe(false);
  }, 180_000);

  it('should show only the photos with the text without an embedding (a quoted text)', async () => {
    const { user, sut, text } = await kiteLibrary();

    const result = await searchKite(sut, user.id, 1, 250, { withEmbedding: false });

    expect(result.sections).toEqual([{ match: SearchMatch.Text, count: 6 }]);
    expect(new Set(result.items.map(({ id }) => id))).toEqual(new Set(text));
    expect(result.lessRelevant).toBe(true);
  }, 180_000);

  it.each([false, true])(
    'should show the same photos and sections page by page as at once (less relevant: %s)',
    async (lessRelevant) => {
      const { user, sut } = await kiteLibrary();
      const byPage = async (size: number) => {
        const ids: string[] = [];
        const sections = new Map<SearchMatch, number>();
        for (let page = 1; ; page++) {
          const result = await searchKite(sut, user.id, page, size, { lessRelevant });
          ids.push(...result.items.map(({ id }) => id));
          for (const { match, count } of result.sections) {
            sections.set(match, (sections.get(match) ?? 0) + count);
          }
          if (!result.hasNextPage) {
            return { ids, sections };
          }
        }
      };

      const atOnce = await byPage(1000);
      expect(new Set(atOnce.ids).size).toBe(atOnce.ids.length);
      expect(atOnce.ids.length).toBe(lessRelevant ? 2030 : 6 + atOnce.sections.get(SearchMatch.Visual)!);
      for (const size of lessRelevant ? [97, 250] : [4, 6, 7]) {
        expect(await byPage(size)).toEqual(atOnce);
      }
    },
    600_000,
  );
});
