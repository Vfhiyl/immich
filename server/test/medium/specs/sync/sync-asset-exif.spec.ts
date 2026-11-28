import { Kysely } from 'kysely';
import { setTimeout as sleep } from 'node:timers/promises';
import { SyncEntityType, SyncRequestType } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { SyncCheckpointRepository } from 'src/repositories/sync-checkpoint.repository.js';
import { SyncRepository } from 'src/repositories/sync.repository.js';
import { DB } from 'src/schema/index.js';
import { SyncTestContext } from 'test/medium.factory.js';
import { factory } from 'test/small.factory.js';
import { getKyselyDB } from 'test/utils.js';

let defaultDatabase: Kysely<DB>;

// eslint-disable-next-line unicorn/no-unnecessary-parameters
const setup = async (db?: Kysely<DB>) => {
  const ctx = new SyncTestContext(db || defaultDatabase);
  const { auth, user, session } = await ctx.newSyncAuthUser();
  return { auth, user, session, ctx };
};

beforeAll(async () => {
  defaultDatabase = await getKyselyDB();
});

describe(SyncRequestType.AssetExifsV1, () => {
  it('should hold back the exif of an asset that changed after the sync began, and what follows it, for the next sync', async () => {
    const { auth, ctx } = await setup();
    const sync = ctx.get(SyncRepository);
    const now = async () => {
      // uuid v7 of now, a millisecond back: wait for the next one, so that what is written next comes after it
      const { nowId } = await ctx.get(SyncCheckpointRepository).getNow();
      await sleep(5);
      return nowId;
    };
    const exifIds = async (nowId: string, ack?: string) => {
      const rows = await Array.fromAsync(
        sync.assetExif.getUpserts({ nowId, userId: auth.user.id, ack: ack ? ({ updateId: ack } as never) : undefined }),
      );
      return rows.map(({ assetId, updateId }) => ({ assetId, updateId }));
    };
    const { asset: before } = await ctx.newAsset({ ownerId: auth.user.id });
    await ctx.newExif({ assetId: before.id, make: 'Canon' });
    const { asset: changed } = await ctx.newAsset({ ownerId: auth.user.id });
    await ctx.newExif({ assetId: changed.id, make: 'Canon' });
    const { asset: after } = await ctx.newAsset({ ownerId: auth.user.id });
    await ctx.newExif({ assetId: after.id, make: 'Canon' });

    // the sync begins; then the thumbnail of one asset is made: the asset changes, its exif does not
    const nowId = await now();
    await ctx.get(AssetRepository).update({ id: changed.id, thumbhash: Buffer.from('thumbhash') });

    // the asset is not sent (it changed after the sync began): neither is its exif, nor what comes after it
    const first = await exifIds(nowId);
    expect(first.map(({ assetId }) => assetId)).toEqual([before.id]);

    // the next sync sends them, from the acknowledgement of the first one
    const second = await exifIds(await now(), first[0].updateId);
    expect(second.map(({ assetId }) => assetId)).toEqual([changed.id, after.id]);
  });

  it('should detect and sync the first asset exif', async () => {
    const { auth, ctx } = await setup();
    const { asset } = await ctx.newAsset({ ownerId: auth.user.id });
    await ctx.newExif({ assetId: asset.id, make: 'Canon' });

    const response = await ctx.syncStream(auth, [SyncRequestType.AssetExifsV1]);
    expect(response).toEqual([
      {
        ack: expect.any(String),
        data: {
          assetId: asset.id,
          city: null,
          country: null,
          dateTimeOriginal: null,
          description: '',
          exifImageHeight: null,
          exifImageWidth: null,
          exposureTime: null,
          fNumber: null,
          fileSizeInByte: null,
          focalLength: null,
          fps: null,
          iso: null,
          latitude: null,
          lensModel: null,
          longitude: null,
          make: 'Canon',
          model: null,
          modifyDate: null,
          orientation: null,
          profileDescription: null,
          projectionType: null,
          rating: null,
          state: null,
          timeZone: null,
        },
        type: SyncEntityType.AssetExifV1,
      },
      expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 }),
    ]);

    await ctx.syncAckAll(auth, response);
    await ctx.assertSyncIsComplete(auth, [SyncRequestType.AssetExifsV1]);
  });

  it('should only sync asset exif for own user', async () => {
    const { auth, ctx } = await setup();
    const { user: user2 } = await ctx.newUser();
    await ctx.newPartner({ sharedById: user2.id, sharedWithId: auth.user.id });
    const { asset } = await ctx.newAsset({ ownerId: user2.id });
    await ctx.newExif({ assetId: asset.id, make: 'Canon' });
    const { session } = await ctx.newSession({ userId: user2.id });
    const auth2 = factory.auth({ session, user: user2 });

    await expect(ctx.syncStream(auth2, [SyncRequestType.AssetExifsV1])).resolves.toEqual([
      expect.objectContaining({ type: SyncEntityType.AssetExifV1 }),
      expect.objectContaining({ type: SyncEntityType.SyncCompleteV1 }),
    ]);
    await ctx.assertSyncIsComplete(auth, [SyncRequestType.AssetExifsV1]);
  });
});
