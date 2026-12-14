import { Kysely } from 'kysely';
import { AssetFileType, StorageBackendDriver } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { StorageBackendRepository } from 'src/repositories/storage-backend.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

const setup = (db: Kysely<DB>) => {
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  return { ctx, sut: ctx.get(StorageBackendRepository) };
};

const local = StorageBackendDriver.Local;

describe(StorageBackendRepository.name, () => {
  describe('register', () => {
    it('should list the built-in backends of a new installation', async () => {
      const { sut } = setup(await getKyselyDB());

      await expect(sut.getRegistered()).resolves.toEqual([
        { id: 'host', driver: local },
        { id: 'media', driver: local },
      ]);
    });

    it('should register new backends and leave registered ones alone', async () => {
      const { sut } = setup(await getKyselyDB());

      await sut.register([{ id: 'originals', driver: local }]);
      await sut.register([
        { id: 'originals', driver: local },
        { id: 'derived', driver: local },
      ]);
      await sut.register([]);

      await expect(sut.getRegistered()).resolves.toEqual([
        { id: 'derived', driver: local },
        { id: 'host', driver: local },
        { id: 'media', driver: local },
        { id: 'originals', driver: local },
      ]);
    });
  });

  describe('isInUse', () => {
    it('should not report a backend without files', async () => {
      const { sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'empty', driver: local }]);

      await expect(sut.isInUse('empty')).resolves.toBe(false);
    });

    it('should report a backend that holds an asset file', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Preview,
        path: '/data/preview.jpg',
        backendId: 'derived',
        key: 'p1',
      });

      await expect(sut.isInUse('derived')).resolves.toBe(true);
    });

    it('should report a backend that holds an original', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'originals', driver: local }]);
      const { user } = await ctx.newUser();
      await ctx.newAsset({ ownerId: user.id, originalFile: { backendId: 'originals', key: 'o1' } });

      await expect(sut.isInUse('originals')).resolves.toBe(true);
    });

    it('should report a backend that holds a person thumbnail', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      await ctx.get(PersonRepository).updateThumbnail({
        ownerId: user.id,
        personGroupId: person.personGroupId,
        thumbnailPath: '/data/face.jpeg',
        thumbnailFile: { backendId: 'derived', key: 'f1' },
      });

      await expect(sut.isInUse('derived')).resolves.toBe(true);
    });

    it('should report a backend that holds a profile image', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      await ctx.get(UserRepository).updateProfileImage(user.id, {
        profileImagePath: '/data/profile.webp',
        profileImageFile: { backendId: 'derived', key: 'u1' },
        profileChangedAt: new Date(),
      });

      await expect(sut.isInUse('derived')).resolves.toBe(true);
    });
  });

  describe('derived files on the local disk', () => {
    const stored = { size: 10, checksum: Buffer.from('checksum'), encryption: Buffer.from('header') };

    it('should list the derived files of an asset still on the local disk, not sidecars nor files on a backend', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: other } = await ctx.newAsset({ ownerId: user.id });
      for (const [type, backendId, key] of [
        [AssetFileType.Thumbnail, 'media', 'thumbs/t.webp'],
        [AssetFileType.Preview, 'media', 'thumbs/p.jpeg'],
        [AssetFileType.Sidecar, 'media', 'upload/s.xmp'],
        [AssetFileType.EncodedVideo, 'derived', 'v1'],
      ] as const) {
        await ctx.newAssetFile({ assetId: asset.id, type, path: `/data/${key}`, backendId, key });
      }
      await ctx.newAssetFile({
        assetId: other.id,
        type: AssetFileType.Thumbnail,
        path: '/data/o',
        backendId: 'derived',
        key: 'o',
      });

      const files = await sut.getLocalAssetFiles(asset.id);

      expect(files.map(({ key }) => key).toSorted((a, b) => a.localeCompare(b))).toEqual([
        'thumbs/p.jpeg',
        'thumbs/t.webp',
      ]);
      expect(files[0]).toEqual(
        expect.objectContaining({
          backendId: 'media',
          path: expect.stringMatching(/^\/data\/thumbs\//),
          owner: { assetFileId: expect.any(String) },
        }),
      );
      const streamed = await Array.fromAsync(sut.streamAssetsWithLocalDerivedFiles());
      expect(streamed).toEqual([{ id: asset.id }]);
    });

    it('should record a moved file where it was stored, unless it was recorded elsewhere meanwhile', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await ctx.newAssetFile({
        assetId: asset.id,
        type: AssetFileType.Thumbnail,
        path: '/data/thumbs/t.webp',
        backendId: 'media',
        key: 'thumbs/t.webp',
      });
      const [file] = await sut.getLocalAssetFiles(asset.id);

      // made again meanwhile: the copy is not recorded
      await expect(
        sut.relocateDerivedFile({ ...file, key: 'thumbs/older.webp' }, { backendId: 'derived', key: 'k0', ...stored }),
      ).resolves.toBe(false);
      await expect(sut.relocateDerivedFile(file, { backendId: 'derived', key: 'k1', ...stored })).resolves.toBe(true);
      // (a second move of the same file finds it moved already)
      await expect(sut.relocateDerivedFile(file, { backendId: 'derived', key: 'k2', ...stored })).resolves.toBe(false);

      await expect(sut.getLocalAssetFiles(asset.id)).resolves.toEqual([]);
      const [row] = await ctx.database
        .selectFrom('asset_file')
        .select(['backendId', 'key', 'size', 'checksum', 'encryption', 'path'])
        .where('assetId', '=', asset.id)
        .execute();
      // the path stays the logical name of the file
      expect(row).toEqual({ backendId: 'derived', key: 'k1', ...stored, path: '/data/thumbs/t.webp' });
    });

    it('should move the thumbnails of people and the profile images of users the same way', async () => {
      const { ctx, sut } = setup(await getKyselyDB());
      await sut.register([{ id: 'derived', driver: local }]);
      const { user } = await ctx.newUser();
      const { person } = await ctx.newPerson({ ownerId: user.id });
      await ctx.get(PersonRepository).updateThumbnail({
        ownerId: user.id,
        personGroupId: person.personGroupId,
        thumbnailPath: '/data/thumbs/face.jpeg',
        thumbnailFile: { backendId: 'media', key: 'thumbs/face.jpeg' },
      });
      await ctx.get(UserRepository).updateProfileImage(user.id, {
        profileImagePath: '/data/profile/p.webp',
        profileImageFile: { backendId: 'media', key: 'profile/p.webp' },
        profileChangedAt: new Date(),
      });

      const keys = await Array.fromAsync(sut.streamLocalDerivedKeys());
      expect(keys.map(({ key }) => key).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual([
        'profile/p.webp',
        'thumbs/face.jpeg',
      ]);
      const people = await Array.fromAsync(sut.streamPeopleWithLocalThumbnail());
      expect(people).toEqual([{ ownerId: user.id, personGroupId: person.personGroupId }]);

      const thumbnail = await sut.getLocalPersonThumbnail(user.id, person.personGroupId);
      expect(thumbnail).toEqual({
        path: '/data/thumbs/face.jpeg',
        backendId: 'media',
        key: 'thumbs/face.jpeg',
        owner: { ownerId: user.id, personGroupId: person.personGroupId },
      });
      const [profileImage] = await sut.getLocalProfileImages();
      expect(profileImage).toEqual({
        path: '/data/profile/p.webp',
        backendId: 'media',
        key: 'profile/p.webp',
        owner: { userId: user.id },
      });

      await expect(sut.relocateDerivedFile(thumbnail!, { backendId: 'derived', key: 'f1', ...stored })).resolves.toBe(
        true,
      );
      await expect(sut.relocateDerivedFile(profileImage, { backendId: 'derived', key: 'u1', ...stored })).resolves.toBe(
        true,
      );

      await expect(sut.getLocalPersonThumbnail(user.id, person.personGroupId)).resolves.toBeUndefined();
      await expect(sut.getLocalProfileImages()).resolves.toEqual([]);
      await expect(sut.isInUse('derived')).resolves.toBe(true);
    });
  });
});
