import { Kysely } from 'kysely';
import { AssetVisibility } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { headDirection } from 'test/fixtures/photo-category.stub.js';
import { newMediumService } from 'test/medium.factory.js';
import { getTestKyselyDB } from 'test/utils.js';

const MODEL = 'ViT-B-32__openai';
const embeddingOf = (category: string) => headDirection(MODEL, category);

const setup = async () => {
  const db: Kysely<DB> = await getTestKyselyDB();
  const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const photo = async (categories: string[], sure: string[], visibility = AssetVisibility.Timeline) => {
    const { asset } = await ctx.newAsset({ ownerId: user.id, visibility });
    await db
      .insertInto('smart_search')
      .values({ assetId: asset.id, embedding: embeddingOf('cat') })
      .execute();
    await new SearchRepository(db).setCategories([{ assetId: asset.id, categories, sureCategories: sure }]);
    return asset.id;
  };
  return { db, ctx, user, photo, sut: new SearchRepository(db) };
};

describe('categories of photos', () => {
  it('should list a category with 3 photos of it, one of them sure, its latest sure one as cover', async () => {
    const { user, photo, sut } = await setup();
    await photo(['cat'], []);
    const sure = await photo(['cat'], ['cat']);
    await photo(['cat'], []);
    // not listed: 2 photos only; 3 none of them sure; archived photos
    await photo(['dog'], ['dog']);
    await photo(['dog'], ['dog']);
    for (let n = 0; n < 3; n++) {
      await photo(['boat'], []);
      await photo(['moon'], ['moon'], AssetVisibility.Archive);
    }

    expect(await sut.getCategories([user.id])).toEqual([{ category: 'cat', count: 3, assetId: sure }]);
  });

  it('should find the photos of a category', async () => {
    const { user, photo, sut } = await setup();
    const cats = [await photo(['cat'], ['cat']), await photo(['cat', 'snow'], [])];
    await photo(['dog'], []);

    const { items } = await sut.searchMetadata(
      { page: 1, size: 10 },
      { userIds: [user.id], category: 'cat', visibility: AssetVisibility.Timeline },
    );

    expect(items.map(({ id }) => id).toSorted()).toEqual(cats.toSorted());
  });

  it('should tell the categories of a photo as its embedding is made, and again when it changes', async () => {
    const { ctx, user, sut } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: user.id });

    await sut.upsert(asset.id, embeddingOf('receipt'), MODEL);
    let row = await sut.getEmbedding(asset.id);
    expect(row?.categories).toContain('receipt');
    expect(row?.categories).not.toContain('cat');

    // without a model (one without heads): none told, to be told by the job
    await sut.upsert(asset.id, embeddingOf('cat'));
    row = await sut.getEmbedding(asset.id);
    expect(row?.categories).toBeNull();
    expect(await sut.getWithoutCategories(10)).toEqual([{ assetId: asset.id, embedding: expect.any(String) }]);

    await sut.upsert(asset.id, embeddingOf('cat'), MODEL);
    row = await sut.getEmbedding(asset.id);
    expect(row?.categories).toContain('cat');
    await sut.clearCategories();
    expect(await sut.getWithoutCategories(10)).toHaveLength(1);
  });
});
