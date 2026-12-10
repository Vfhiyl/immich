import { Kysely } from 'kysely';
import { AssetStatus } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { TrashRepository } from 'src/repositories/trash.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

let database: Kysely<DB>;

beforeAll(async () => {
  database = await getKyselyDB();
});

const setup = async () => {
  const { ctx } = newMediumService(BaseService, { database, real: [], mock: [LoggingRepository] });
  const { user } = await ctx.newUser();
  const deletedAt = new Date('2026-12-01T00:00:00.000Z');
  const { asset: trashed } = await ctx.newAsset({ ownerId: user.id, deletedAt, status: AssetStatus.Trashed });
  // trashed by the user, its file gone afterwards
  const { asset: trashedThenOffline } = await ctx.newAsset({
    ownerId: user.id,
    deletedAt,
    status: AssetStatus.Trashed,
    isOffline: true,
  });
  // put in the trash by the scan of its library, its file gone
  const { asset: offline } = await ctx.newAsset({
    ownerId: user.id,
    deletedAt,
    status: AssetStatus.Active,
    isOffline: true,
  });
  const stateOf = (id: string) =>
    database.selectFrom('asset').select(['status', 'deletedAt']).where('id', '=', id).executeTakeFirstOrThrow();
  const expectOfflineKept = async () => {
    await expect(stateOf(trashedThenOffline.id)).resolves.toEqual({ status: AssetStatus.Trashed, deletedAt });
    await expect(stateOf(offline.id)).resolves.toEqual({ status: AssetStatus.Active, deletedAt });
  };
  return { sut: new TrashRepository(database), user, trashed, trashedThenOffline, offline, stateOf, expectOfflineKept };
};

describe(TrashRepository.name, () => {
  it('should restore the trash but its offline assets', async () => {
    const { sut, user, trashed, stateOf, expectOfflineKept } = await setup();
    await expect(sut.restore(user.id)).resolves.toBe(1);
    await expect(stateOf(trashed.id)).resolves.toEqual({ status: AssetStatus.Active, deletedAt: null });
    await expectOfflineKept();
  });

  it('should restore assets by id but offline ones', async () => {
    const { sut, trashed, trashedThenOffline, offline, stateOf, expectOfflineKept } = await setup();
    await expect(sut.restoreAll([trashed.id, trashedThenOffline.id, offline.id])).resolves.toEqual([trashed.id]);
    await expect(stateOf(trashed.id)).resolves.toEqual({ status: AssetStatus.Active, deletedAt: null });
    await expectOfflineKept();
  });

  it('should empty the trash but its offline assets', async () => {
    const { sut, user, trashed, stateOf, expectOfflineKept } = await setup();
    await expect(sut.empty(user.id)).resolves.toBe(1);
    await expect(stateOf(trashed.id)).resolves.toMatchObject({ status: AssetStatus.Deleted });
    await expectOfflineKept();
  });
});
