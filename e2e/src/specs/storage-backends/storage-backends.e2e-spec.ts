import { randomBytes } from 'node:crypto';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  Api,
  ImmichServer,
  LocalBackend,
  S3Service,
  TestEnvironment,
  eventually,
  runEncryptionTool,
  runExportTool,
  sha1,
  testAssetDir,
} from 'src/storage-backends.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const photoPath = join(testAssetDir, 'formats/jpg/el_torcal_rocks.jpg');
const motionPhotoPath = join(testAssetDir, 'formats/motionphoto/pixel-6-pro.jpg');
const otherPhotoPath = join(testAssetDir, 'formats/webp/denali.webp');
const pngPath = join(testAssetDir, 'formats/png/density_plot.png');
const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);

type OriginalRow = {
  backendId: string;
  key: string;
  size: string;
  checksum: string;
  encryption: string | null;
  originalPath: string;
};
type FileRow = {
  type: string;
  backendId: string;
  key: string;
  size: string;
  checksum: string | null;
  encryption: string | null;
  path: string;
};

const getOriginal = async (environment: TestEnvironment, assetId: string) => {
  const [row] = await environment.query<OriginalRow>(
    `select o."backendId", o.key, o.size, encode(o.checksum, 'hex') as checksum,
       encode(o.encryption, 'hex') as encryption, a."originalPath"
     from asset a join asset_original_file o on o."assetId" = a.id where a.id = $1`,
    [assetId],
  );
  return row;
};

/** What the server logged lately, so that a failed test shows why */
const printServerLogs = (test: string, server?: ImmichServer) => {
  const lines = server?.logs.split('\n') ?? [];
  console.log(`Server output for "${test}" (last 80 lines):\n${lines.slice(-80).join('\n')}`);
};

/** The id of the master key that wrapped the key of a file, from its recorded header (bytes 18 to 26) */
const masterKeyIdOf = ({ encryption }: { encryption: string | null }) => encryption?.slice(36, 52);

const getFiles = (environment: TestEnvironment, assetId: string) =>
  environment.query<FileRow>(
    `select type, "backendId", key, size, encode(checksum, 'hex') as checksum, encode(encryption, 'hex') as encryption,
       path
     from asset_file where "assetId" = $1 order by type`,
    [assetId],
  );

describe('storage backends for originals and derived files', () => {
  let environment: TestEnvironment;
  let server: ImmichServer;
  let api: Api;
  let photo: Buffer;
  let assetId: string;

  beforeAll(async () => {
    environment = await TestEnvironment.create();
    await environment.writeBackends([
      { id: 'originals', role: 'originals' },
      { id: 'derived', role: 'derived' },
    ]);
    server = await ImmichServer.start(environment);
    api = await Api.signUpAdmin();

    photo = await readFile(photoPath);
    ({ id: assetId } = await api.upload(photoPath, photo));
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') {
      printServerLogs(task.name, server);
    }
  });

  afterAll(async () => {
    await server?.stop();
    await environment?.destroy();
  });

  it('should register the configured backends on startup', () => {
    expect(server.logs).toContain('Using storage backends: originals (originals), derived (derived)');
  });

  it('should store an upload on the originals backend and remove the uploaded file', async () => {
    const original = await getOriginal(environment, assetId);

    expect(original).toEqual({
      backendId: 'originals',
      key: uuid,
      size: String(photo.length),
      checksum: sha1(photo),
      // local backends are not encrypted unless configured to be
      encryption: null,
      originalPath: expect.stringContaining(join(environment.mediaLocation, 'upload')),
    });
    await expect(readFile(join(environment.backendRoot('originals'), original.key))).resolves.toEqual(photo);
    await eventually(() => expect(stat(original.originalPath)).rejects.toThrow('ENOENT'));
  });

  it('should store thumbnails on the derived backend under their logical path', async () => {
    const files = await eventually(async () => {
      const files = await getFiles(environment, assetId);
      expect(files.map(({ type }) => type)).toEqual(['preview', 'thumbnail']);
      return files;
    });

    for (const file of files) {
      expect(file).toEqual(
        expect.objectContaining({ backendId: 'derived', key: uuid, path: expect.stringContaining(assetId) }),
      );
      const stored = await stat(join(environment.backendRoot('derived'), file.key));
      expect(String(stored.size)).toBe(file.size);
    }
    await expect(environment.listStaging()).resolves.toEqual([]);
  });

  it('should extract metadata from the stored original, keeping the modification time from the upload', async () => {
    const [exif] = await eventually(async () => {
      const rows = await environment.query<{ make: string; size: string; modifyDate: Date }>(
        `select make, "fileSizeInByte" as size, "modifyDate" from asset_exif where "assetId" = $1`,
        [assetId],
      );
      expect(rows[0]?.make).toBeTruthy();
      return rows;
    });

    expect(exif).toEqual({
      make: 'SONY',
      size: String(photo.length),
      modifyDate: new Date('2020-01-02T03:04:05.000Z'),
    });
  });

  it('should serve originals, thumbnails and byte ranges from the backends', async () => {
    await expect(api.download(`/assets/${assetId}/original`)).resolves.toEqual({ status: 200, body: photo });

    const [, thumbnail] = await getFiles(environment, assetId);
    const storedThumbnail = await readFile(join(environment.backendRoot('derived'), thumbnail.key));
    await expect(api.download(`/assets/${assetId}/thumbnail?size=thumbnail`)).resolves.toEqual({
      status: 200,
      body: storedThumbnail,
    });

    await expect(api.download(`/assets/${assetId}/original`, { Range: 'bytes=100-199' })).resolves.toEqual({
      status: 206,
      body: photo.subarray(100, 200),
    });
  });

  it('should store motion photo videos on the originals backend and their encoded videos on the derived backend', async () => {
    const { id } = await api.upload(motionPhotoPath, await readFile(motionPhotoPath));

    const [video] = await eventually(async () => {
      const rows = await environment.query<{ id: string; backendId: string }>(
        `select v.id, o."backendId" from asset a
         join asset v on v.id = a."livePhotoVideoId"
         join asset_original_file o on o."assetId" = v.id
         where a.id = $1`,
        [id],
      );
      expect(rows).toHaveLength(1);
      return rows;
    });
    expect(video.backendId).toBe('originals');

    const encoded = await eventually(
      async () => {
        const files = await getFiles(environment, video.id);
        expect(files).toEqual([expect.objectContaining({ type: 'encoded_video', backendId: 'derived', key: uuid })]);
        return files[0];
      },
      { timeout: 60_000 },
    );
    await expect(stat(join(environment.backendRoot('derived'), encoded.key))).resolves.toBeTruthy();
  });

  it('should keep the files of permanently deleted assets until their deletion delay has passed', async () => {
    const assets = await environment.query<{ id: string }>(
      `select id from asset where "livePhotoVideoId" is not null or id = $1`,
      [assetId],
    );
    // no job still makes files for them
    await api.waitForIdleQueues();
    const stored = [...(await environment.listBackend('originals')), ...(await environment.listBackend('derived'))];
    await api.deleteAssets(assets.map(({ id }) => id));

    await eventually(async () => {
      await expect(environment.query(`select id from asset`)).resolves.toEqual([]);
      // files are also registered before they are written, in case they are never recorded
      const registered = await environment.query<{ key: string }>(
        `select key from storage_deletion where not "isWrite"`,
      );
      expect(registered.map(({ key }) => key)).toEqual(expect.arrayContaining(stored));
      expect(registered).toHaveLength(stored.length);
    });
    await expect(environment.listBackend('originals')).resolves.not.toEqual([]);

    await environment.makeDeletionsDue();
    await server.stop();
    server = await ImmichServer.start(environment);

    // by the deletion job the restarted server queues, behind its other work at startup
    await eventually(
      async () => {
        await expect(environment.listBackend('originals')).resolves.toEqual([]);
        await expect(environment.listBackend('derived')).resolves.toEqual([]);
        await expect(environment.query(`select key from storage_deletion`)).resolves.toEqual([]);
      },
      { timeout: 60_000 },
    );
    // (the restart and its wait take longer than a test may by default)
  }, 180_000);

  it('should refuse to start while a backend that holds files is not configured', async () => {
    const { id } = await api.upload(photoPath, photo);
    await eventually(() => expect(getOriginal(environment, id)).resolves.toBeTruthy());
    await server.stop();

    await environment.writeBackends([{ id: 'derived', role: 'derived' }]);
    await expect(ImmichServer.start(environment)).rejects.toThrow(
      `Storage backend originals still holds files but is not configured in ${environment.backendsFile}`,
    );

    await environment.writeBackends([
      { id: 'originals', role: 'originals' },
      { id: 'derived', role: 'derived' },
    ]);
    server = await ImmichServer.start(environment);
    api = await Api.login({ email: 'admin@immich.cloud', password: 'admin' });
    await expect(api.download(`/assets/${id}/original`)).resolves.toEqual({ status: 200, body: photo });
  });
});

describe('storage backends on an S3 service', () => {
  let environment: TestEnvironment;
  let s3: S3Service;
  let server: ImmichServer;
  let api: Api;
  let photo: Buffer;
  let assetId: string;

  const backends = ({ originalsPrefix = 'originals/', withReplica = true } = {}): LocalBackend[] => {
    const backends: LocalBackend[] = [
      { id: 'originals', role: 'originals', s3: { service: s3, prefix: originalsPrefix } },
      { id: 'derived', role: 'derived', s3: { service: s3, prefix: 'derived/' } },
      { id: 'backups', role: 'backup', s3: { service: s3, prefix: 'backups/' } },
    ];
    if (withReplica) {
      backends.push({
        id: 'replica',
        role: 'replica',
        replicaOf: ['originals', 'backup'],
        s3: { service: s3, prefix: 'replica/' },
      });
    }
    return backends;
  };
  /** Where the replica keeps the copies of a backend */
  const replicaFolder = (backendId: string) => join(environment.backendRoot('replica'), backendId);
  /** The copies of a backend on the replica, without the probes of a startup check while it took the backend's place */
  const listReplica = async (backendId: string) => {
    let entries: string[] = [];
    try {
      entries = await readdir(replicaFolder(backendId));
    } catch {
      // the service removes a folder once its last object is gone
    }
    return entries.filter((name) => name !== '.immich-probe').toSorted((a, b) => a.localeCompare(b));
  };

  beforeAll(async () => {
    environment = await TestEnvironment.create();
    s3 = await S3Service.start(environment);
    await environment.writeBackends(backends());
    server = await ImmichServer.start(environment);
    api = await Api.signUpAdmin();

    photo = await readFile(photoPath);
    ({ id: assetId } = await api.upload(photoPath, photo));
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') {
      printServerLogs(task.name, server);
    }
  });

  afterAll(async () => {
    await server?.stop();
    s3?.stop();
    await environment?.destroy();
  });

  it('should store an upload as an encrypted object and remove the uploaded file', async () => {
    const original = await getOriginal(environment, assetId);

    // size and checksum are those of the photo, the object holds it encrypted
    expect(original).toEqual(
      expect.objectContaining({
        backendId: 'originals',
        key: uuid,
        size: String(photo.length),
        checksum: sha1(photo),
        encryption: expect.stringMatching(/^[0-9a-f]{132}$/),
      }),
    );
    const stored = await readFile(join(environment.backendRoot('originals'), original.key));
    expect(stored.length).toBeGreaterThan(photo.length);
    expect(stored.includes(photo.subarray(0, 64))).toBe(false);
    await eventually(() => expect(stat(original.originalPath)).rejects.toThrow('ENOENT'));
  });

  it('should generate thumbnails from the stored original and store them as encrypted objects', async () => {
    const files = await eventually(async () => {
      const files = await getFiles(environment, assetId);
      expect(files.map(({ type }) => type)).toEqual(['preview', 'thumbnail']);
      return files;
    });

    for (const file of files) {
      expect(file).toEqual(expect.objectContaining({ backendId: 'derived', encryption: expect.any(String) }));
      const stored = await stat(join(environment.backendRoot('derived'), file.key));
      expect(stored.size).toBeGreaterThan(Number(file.size));
    }
    await eventually(() => expect(environment.listStaging()).resolves.toEqual([]));
    // the upload was kept for processing, and removed once its thumbnails were made
    await eventually(() => expect(environment.listLocalCopies()).resolves.toEqual([]));
  });

  it('should extract metadata from the stored original', async () => {
    await eventually(async () => {
      const [exif] = await environment.query<{ make: string; modifyDate: Date }>(
        `select make, "modifyDate" from asset_exif where "assetId" = $1`,
        [assetId],
      );
      expect(exif).toEqual({ make: 'SONY', modifyDate: new Date('2020-01-02T03:04:05.000Z') });
    });
  });

  it('should stream originals, thumbnails and byte ranges from the service', async () => {
    await expect(api.download(`/assets/${assetId}/original`)).resolves.toEqual({ status: 200, body: photo });
    await expect(api.download(`/assets/${assetId}/original`, { Range: 'bytes=100-199' })).resolves.toEqual({
      status: 206,
      body: photo.subarray(100, 200),
    });
    await expect(api.download(`/assets/${assetId}/original`, { Range: 'bytes=-10' })).resolves.toEqual({
      status: 206,
      body: photo.subarray(-10),
    });
    await expect(api.download(`/assets/${assetId}/original`, { Range: `bytes=${photo.length}-` })).resolves.toEqual(
      expect.objectContaining({ status: 416 }),
    );

    const [, thumbnail] = await getFiles(environment, assetId);
    const { status, body } = await api.download(`/assets/${assetId}/thumbnail?size=thumbnail`);
    expect(status).toBe(200);
    expect(body.length).toBe(Number(thumbnail.size));
    expect(sha1(body)).toBe(thumbnail.checksum);
  });

  it('should serve thumbnails from the local cache', async () => {
    const [, thumbnail] = await getFiles(environment, assetId);
    await expect(environment.listLocalCopies({ cache: true })).resolves.toContain(thumbnail.key);

    // without the object, the thumbnail can only come from the cache
    await rm(join(environment.backendRoot('derived'), thumbnail.key));
    const { status, body } = await api.download(`/assets/${assetId}/thumbnail?size=thumbnail`);
    expect(status).toBe(200);
    expect(sha1(body)).toBe(thumbnail.checksum);
  });

  it('should answer a conditional request for an unchanged blob without the content', async () => {
    const original = await getOriginal(environment, assetId);
    await expect(
      api.download(`/assets/${assetId}/original`, { 'If-None-Match': `"${original.key}"` }),
    ).resolves.toEqual({
      status: 304,
      body: Buffer.alloc(0),
    });
  });

  it('should put stored originals into downloaded archives', async () => {
    const { status, body } = await api.downloadArchive([assetId]);

    expect(status).toBe(200);
    // the archive stores files uncompressed
    expect(body.includes(photo)).toBe(true);
  });

  it('should extract, store and encode motion photo videos', async () => {
    const { id } = await api.upload(motionPhotoPath, await readFile(motionPhotoPath));

    const [video] = await eventually(async () => {
      const rows = await environment.query<{ id: string; backendId: string }>(
        `select v.id, o."backendId" from asset a
         join asset v on v.id = a."livePhotoVideoId"
         join asset_original_file o on o."assetId" = v.id
         where a.id = $1`,
        [id],
      );
      expect(rows).toHaveLength(1);
      return rows;
    });
    expect(video.backendId).toBe('originals');

    await eventually(
      async () => {
        const files = await getFiles(environment, video.id);
        expect(files).toEqual([expect.objectContaining({ type: 'encoded_video', backendId: 'derived', key: uuid })]);
      },
      { timeout: 60_000 },
    );
  });

  it('should recover an original from the stored object and the master key file alone', async () => {
    const original = await getOriginal(environment, assetId);
    const target = join(environment.root, 'recovered.jpg');

    // the object as the service stores it, as a copy of the bucket would hold it
    const output = await runEncryptionTool([
      'decrypt',
      '--keys',
      environment.masterKeyFile,
      join(environment.backendRoot('originals'), original.key),
      target,
    ]);

    await expect(readFile(target)).resolves.toEqual(photo);
    expect(output).toContain(`stored as ${original.key}`);
    expect(output).toContain('originalFileName: el_torcal_rocks.jpg');
  });

  it('should recover a deleted original as a new photo, or delete it early with the administrator password', async () => {
    type Deleted = { items: Array<{ id: string; originalFileName: string; size: number }> };
    const content = await readFile(pngPath);
    const { id } = await api.upload(pngPath, content);
    const { id: other } = await api.upload(otherPhotoPath, await readFile(otherPhotoPath));
    await eventually(() => expect(getFiles(environment, id)).resolves.toHaveLength(2), { timeout: 60_000 });
    await api.deleteAssets([id, other]);

    const deleted = await eventually(async () => {
      const { body } = await api.json<Deleted>('/admin/storage/deletions/originals');
      const names = body.items.map(({ originalFileName }) => originalFileName);
      expect(names).toEqual(expect.arrayContaining(['density_plot.png', 'denali.webp']));
      return body.items;
    });
    const png = deleted.find(({ originalFileName }) => originalFileName === 'density_plot.png')!;
    const webp = deleted.find(({ originalFileName }) => originalFileName === 'denali.webp')!;
    expect(png.size).toBe(content.length);

    // a look at it first, decrypted
    await expect(api.download(`/admin/storage/deletions/originals/${png.id}/file`)).resolves.toEqual({
      status: 200,
      body: content,
    });

    const imported = await api.json<{ id: string; status: string }>(
      `/admin/storage/deletions/originals/${png.id}/import`,
      { method: 'POST', body: {} },
    );
    expect(imported).toEqual({ status: 201, body: { id: expect.not.stringMatching(id), status: 'created' } });
    await expect(api.download(`/assets/${imported.body.id}/original`)).resolves.toEqual({ status: 200, body: content });
    await eventually(() => expect(getFiles(environment, imported.body.id)).resolves.toHaveLength(2), {
      timeout: 60_000,
    });

    const [{ key }] = await environment.query<{ key: string }>(`select key from storage_deletion where id = $1`, [
      webp.id,
    ]);
    const purge = (password: string) =>
      api.json(`/admin/storage/deletions/originals/${webp.id}/purge`, { method: 'POST', body: { password } });
    await expect(purge('wrong')).resolves.toMatchObject({ status: 401 });
    await expect(environment.listBackend('originals')).resolves.toContain(key);
    await expect(purge('admin')).resolves.toMatchObject({ status: 204 });
    await expect(environment.listBackend('originals')).resolves.not.toContain(key);
    await expect(api.json(`/admin/storage/deletions/originals/${webp.id}/file`)).resolves.toMatchObject({
      status: 404,
    });
  });

  it('should report the status of deleting files from storage', async () => {
    const { status, body } = await api.json('/admin/storage/deletions');
    expect(status).toBe(200);
    expect(body).toEqual(
      expect.objectContaining({ isPaused: false, delayDays: 360, pendingOriginals: expect.any(Number) }),
    );
  });

  it('should store database backups on the backend for backups, readable with the master key alone', async () => {
    type Stored = { backups: Array<{ key: string; filename: string; size: number }> };
    await expect(api.json('/jobs', { method: 'POST', body: { name: 'backup-database' } })).resolves.toMatchObject({
      status: 204,
    });

    const [backup] = await eventually(
      async () => {
        const { body } = await api.json<Stored>('/admin/storage/database-backups');
        expect(body.backups).toEqual([
          {
            key: uuid,
            filename: expect.stringMatching(/^immich-db-backup-.*\.sql\.gz$/),
            size: expect.any(Number),
            createdAt: expect.any(String),
          },
        ]);
        return body.backups;
      },
      { timeout: 60_000 },
    );

    // the object holds the backup encrypted, under a random key
    const object = join(environment.backendRoot('backups'), backup.key);
    const stored = await readFile(object);
    expect(stored.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(false);
    const target = join(environment.root, 'restored.sql.gz');
    await runEncryptionTool(['decrypt', '--keys', environment.masterKeyFile, object, target]);
    expect(gunzipSync(await readFile(target)).toString()).toContain('PostgreSQL database dump');

    // fetched into the backups folder, where it can be restored like any backup
    await expect(
      api.json(`/admin/storage/database-backups/${backup.key}/fetch`, { method: 'POST' }),
    ).resolves.toMatchObject({ status: 201, body: { filename: `uploaded-${backup.filename}` } });
    const { body: local } = await api.json<{ backups: Array<{ filename: string }> }>('/admin/database-backups');
    expect(local.backups.map(({ filename }) => filename)).toContain(`uploaded-${backup.filename}`);
  });

  it('should restore the latest stored backup in a drill, and read back originals it records', async () => {
    type Run = {
      status: string;
      restoredBackup?: string;
      restoredAssets?: number;
      checked: number;
      stoppedBecause?: string;
    };
    const { body: stored } = await api.json<{ backups: Array<{ filename: string }> }>(
      '/admin/storage/database-backups',
    );
    await expect(
      api.json('/admin/storage/checks', { method: 'POST', body: { kind: 'restore_drill' } }),
    ).resolves.toMatchObject({ status: 204 });

    const drill = await eventually(
      async () => {
        const { body } = await api.json<{ lastRestoreDrill: Run | null }>('/admin/storage/checks');
        expect(body.lastRestoreDrill?.status).toMatch(/^(ok|issues|failed)$/);
        return body.lastRestoreDrill!;
      },
      { timeout: 120_000 },
    );

    expect(drill).toMatchObject({ status: 'ok', restoredBackup: stored.backups[0].filename });
    expect(drill.restoredAssets).toBeGreaterThan(0);
    expect(drill.checked).toBeGreaterThan(0);
    // the database of the drill is gone again
    await expect(
      environment.query(`select datname from pg_database where datname like '%restore_drill'`),
    ).resolves.toEqual([]);
  });

  it('should copy originals and database backups to the replica, as they are stored', async () => {
    type Replicas = { replicas: Array<{ id: string; sourceFiles: number; copied: number; pending: number }> };
    const original = await getOriginal(environment, assetId);
    await eventually(
      async () => {
        const { body } = await api.json<Replicas>('/admin/storage/replicas');
        expect(body.replicas).toEqual([expect.objectContaining({ id: 'replica', pending: 0, failing: 0 })]);
        // and the copies of deleted originals, which are kept as long as the originals
        expect(body.replicas[0].copied).toBeGreaterThanOrEqual(body.replicas[0].sourceFiles);
        await expect(readFile(join(replicaFolder('originals'), original.key))).resolves.toEqual(
          await readFile(join(environment.backendRoot('originals'), original.key)),
        );
      },
      { timeout: 60_000 },
    );

    // copied when they are stored, with the same keys
    const stored = await environment.listBackend('backups');
    expect(stored.length).toBeGreaterThan(0);
    await expect(listReplica('backups')).resolves.toEqual(stored);
  }, 90_000);

  it('should read the originals from the replica once it takes the place of the lost originals backend', async () => {
    await server.stop();
    // the backend points at the folder the replica keeps its copies in
    await environment.writeBackends(backends({ originalsPrefix: 'replica/originals/', withReplica: false }), {
      keepMasterKey: true,
    });
    server = await ImmichServer.start(environment);

    await expect(api.download(`/assets/${assetId}/original`)).resolves.toEqual({ status: 200, body: photo });

    await server.stop();
    await environment.writeBackends(backends(), { keepMasterKey: true });
    server = await ImmichServer.start(environment);
  });

  it('should keep reading files after the master key was rotated, and encrypt new files with the new key', async () => {
    const before = await getOriginal(environment, assetId);
    const output = await runEncryptionTool(['generate-key', '--rotate', environment.masterKeyFile]);
    const [, newKeyId] = /Added master key ([0-9a-f]{16})/.exec(output) ?? [];
    expect(newKeyId).toBeDefined();
    expect(masterKeyIdOf(before)).not.toBe(newKeyId);

    await server.stop();
    server = await ImmichServer.start(environment);

    await expect(api.download(`/assets/${assetId}/original`)).resolves.toEqual({ status: 200, body: photo });
    const other = await readFile(otherPhotoPath);
    const { id } = await api.upload(otherPhotoPath, other);
    expect(masterKeyIdOf(await getOriginal(environment, id))).toBe(newKeyId);
    await expect(api.download(`/assets/${id}/original`)).resolves.toEqual({ status: 200, body: other });
  });

  it('should refuse to start when the key file lost a master key that encrypted files', async () => {
    const keyFile = await readFile(environment.masterKeyFile, 'utf8');
    const current = keyFile.split('\n').find((line) => line && !line.startsWith('#'));
    await server.stop();

    await writeFile(environment.masterKeyFile, `${current}\n`);
    await expect(ImmichServer.start(environment)).rejects.toThrow(
      `Files were encrypted with master keys that are not in ${environment.masterKeyFile}`,
    );

    await writeFile(environment.masterKeyFile, keyFile);
    server = await ImmichServer.start(environment);
  });

  it('should report stored files that were damaged or lost, after two checks', async () => {
    type Issues = { items: Array<{ backendId: string; key: string; kind: string }> };
    type Run = { kind: string; status: string; finishedAt: string | null };
    const content = Buffer.concat([await readFile(photoPath), randomBytes(1000)]);
    const { id } = await api.upload(photoPath, content);
    const files = await eventually(async () => {
      const files = await getFiles(environment, id);
      expect(files).toHaveLength(2);
      return files;
    });
    const original = await getOriginal(environment, id);
    // old enough to be checked: new files are left alone for a while
    await environment.query(
      `update asset_original_file set "createdAt" = now() - interval '10 days' where "assetId" = $1`,
      [id],
    );
    await environment.query(`update asset_file set "createdAt" = now() - interval '10 days' where "assetId" = $1`, [
      id,
    ]);

    const stored = join(environment.backendRoot('originals'), original.key);
    const damaged = await readFile(stored);
    damaged[200] ^= 1;
    await writeFile(stored, damaged);
    const [, thumbnail] = files;
    await rm(join(environment.backendRoot('derived'), thumbnail.key));

    const runCheck = async (kind: string) => {
      const before = await api.json<Run[]>(`/admin/storage/checks/runs?kind=${kind}`);
      await expect(api.json('/admin/storage/checks', { method: 'POST', body: { kind } })).resolves.toMatchObject({
        status: 204,
      });
      await eventually(
        async () => {
          const { body } = await api.json<Run[]>(`/admin/storage/checks/runs?kind=${kind}`);
          expect(body.length).toBe(before.body.length + 1);
          expect(body[0].finishedAt).not.toBeNull();
        },
        { timeout: 60_000 },
      );
    };
    for (const kind of ['verify', 'verify', 'reconcile', 'reconcile']) {
      await runCheck(kind);
    }

    const { body } = await api.json<Issues>('/admin/storage/checks/issues');
    expect(body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ backendId: 'originals', key: original.key, kind: 'corrupt' }),
        expect.objectContaining({ backendId: 'derived', key: thumbnail.key, kind: 'missing' }),
      ]),
    );
    const { body: summary } = await api.json<{ openIssues: Record<string, number> }>('/admin/storage/checks');
    expect(summary.openIssues).toMatchObject({ corrupt: 1, missing: 1 });
    // the checks only report
    await expect(readFile(stored)).resolves.toEqual(damaged);
  });

  it('should count the requests to the service by what made them, and estimate their cost', async () => {
    type Usage = {
      backends: Array<{
        backendId: string;
        days: Array<{ requests: { write: number; read: number }; bytesSent: number }>;
        purposes: Array<{ purpose: string }>;
        cost: { currency: string; total: number } | null;
        budget: { amount: number; monthToDate: number; projected: number } | null;
      }>;
    };
    // the prices are part of the system settings, here in the configuration file
    const config = JSON.parse(await readFile(environment.configFile, 'utf8'));
    const prices = { currency: 'CNY', storageGbMonth: 0.1, writeRequests10k: 0.01, readRequests10k: 0.01 };
    await writeFile(
      environment.configFile,
      JSON.stringify({
        ...config,
        storagePricing: {
          backends: [{ backendId: 'originals', ...prices, deleteRequests10k: 0, egressGb: 0.5, monthlyBudget: 100 }],
        },
      }),
    );
    await server.stop();
    server = await ImmichServer.start(environment);
    await api.upload(otherPhotoPath, Buffer.concat([await readFile(otherPhotoPath), randomBytes(100)]));

    // counted requests are written to the database every few seconds
    const body = await eventually(async () => {
      const { body } = await api.json<Usage>('/admin/storage/usage');
      const originals = body.backends.find(({ backendId }) => backendId === 'originals');
      expect(originals?.purposes.map(({ purpose }) => purpose)).toEqual(
        expect.arrayContaining(['api', 'StorageReplicate']),
      );
      return body;
    });
    const originals = body.backends.find(({ backendId }) => backendId === 'originals');
    expect(originals?.days.some(({ requests, bytesSent }) => requests.write > 0 && bytesSent > 0)).toBe(true);
    expect(originals?.cost).toMatchObject({ currency: 'CNY', total: expect.any(Number) });
    expect(originals?.budget).toMatchObject({
      amount: 100,
      monthToDate: expect.any(Number),
      projected: expect.any(Number),
    });
    const replica = body.backends.find(({ backendId }) => backendId === 'replica');
    expect(replica?.days.some(({ requests }) => requests.write > 0)).toBe(true);
    expect(replica?.cost).toBeNull();
    expect(replica?.budget).toBeNull();
  });

  it('should export the originals with their metadata, from the database or from the objects alone', async () => {
    const owner = await environment.query<{ email: string; localDateTime: Date }>(
      `select u.email, a."localDateTime" from asset a join "user" u on u.id = a."ownerId" where a.id = $1`,
      [assetId],
    );
    const day = owner[0].localDateTime.toISOString().slice(0, 10);
    const output = join(environment.root, 'export');
    const result = await runExportTool([
      '--storage',
      environment.backendsFile,
      '--database',
      environment.databaseUrl,
      '--output',
      output,
    ]);
    // the original damaged by the check above is reported, the others are exported
    expect(result).toMatchObject({ code: 1, stdout: expect.stringMatching(/already exported 0, failed 1/) });
    expect(result.stderr).toContain('failed integrity check');
    // other uploads of the photo have the same name, and get a number
    const folder = join(output, owner[0].email, day.slice(0, 4), day);
    const names = await readdir(folder);
    const descriptions = names.filter((name) => name.endsWith('.json'));
    const descriptionsById = new Map<string, string>();
    for (const name of descriptions) {
      const { id } = JSON.parse(await readFile(join(folder, name), 'utf8'));
      descriptionsById.set(id, name.slice(0, -'.json'.length));
    }
    const exportedName = descriptionsById.get(assetId)!;
    expect(exportedName).toMatch(/^el_torcal_rocks( \(\d+\))?\.jpg$/);
    await expect(readFile(join(folder, exportedName))).resolves.toEqual(photo);
    await expect(readFile(join(folder, `${exportedName}.xmp`), 'utf8')).resolves.toContain('exif:DateTimeOriginal');

    // without the database, the encrypted objects tell their file name and owner
    const fromObjects = join(environment.root, 'export-objects');
    await expect(
      runExportTool(['--storage', environment.backendsFile, '--output', fromObjects]),
    ).resolves.toMatchObject({
      stdout: expect.stringMatching(/failed 1/),
    });
    const exported = await readdir(fromObjects, { recursive: true });
    expect(exported.some((path) => /\/el_torcal_rocks( \(\d+\))?\.jpg$/.test(path))).toBe(true);
  });

  it('should export the originals when an administrator starts it, named by the storage template', async () => {
    type Export = {
      location: string | null;
      usesStorageTemplate: boolean;
      state: {
        status: string;
        total: number;
        exported: number;
        skipped: number;
        failed: number;
        lastError: string | null;
      } | null;
    };
    const [{ email, fileCreatedAt }] = await environment.query<{ email: string; fileCreatedAt: Date }>(
      `select u.email, a."fileCreatedAt" from asset a join "user" u on u.id = a."ownerId" where a.id = $1`,
      [assetId],
    );
    // the storage template names the files of exports; the settings are in the configuration file
    const config = JSON.parse(await readFile(environment.configFile, 'utf8'));
    await writeFile(
      environment.configFile,
      JSON.stringify({ ...config, storageTemplate: { enabled: true, template: '{{y}}/{{filename}}' } }),
    );
    await server.stop();
    server = await ImmichServer.start(environment);

    const { body: before } = await api.json<Export>('/admin/storage/export');
    expect(before).toMatchObject({ location: environment.exportLocation, usesStorageTemplate: true });
    const run = async () => {
      await expect(api.json('/admin/storage/export', { method: 'POST', body: {} })).resolves.toMatchObject({
        status: 204,
      });
      return eventually(
        async () => {
          const { body } = await api.json<Export>('/admin/storage/export');
          expect(body.state?.status).toBe('done');
          return body.state!;
        },
        { timeout: 60_000 },
      );
    };

    const first = await run();
    // the original damaged by the check above is reported, the others are exported
    expect(first).toMatchObject({ failed: 1, lastError: expect.stringContaining('failed integrity check') });
    expect(first.exported).toBe(first.total - 1);
    const folder = join(environment.exportLocation, email, String(fileCreatedAt.getFullYear()));
    const names = await readdir(folder);
    const exportedName = await (async () => {
      for (const name of names) {
        if (!name.endsWith('.json')) {
          continue;
        }
        const { id } = JSON.parse(await readFile(join(folder, name), 'utf8'));
        if (id === assetId) {
          return name.slice(0, -'.json'.length);
        }
      }
    })();
    expect(exportedName).toMatch(/^el_torcal_rocks( \(\d+\))?\.jpg$/);
    await expect(readFile(join(folder, exportedName!))).resolves.toEqual(photo);
    await expect(readFile(join(folder, `${exportedName}.xmp`), 'utf8')).resolves.toContain('exif:DateTimeOriginal');

    // started again: what was exported is kept
    await expect(run()).resolves.toMatchObject({ exported: 0, skipped: first.exported, failed: 1 });
  });

  it('should remove every object of permanently deleted assets', async () => {
    await eventually(
      async () => {
        const rows = await environment.query<{ count: string }>(
          `select count(*) from asset_job_status where "metadataExtractedAt" is null`,
        );
        expect(rows[0].count).toBe('0');
      },
      { timeout: 60_000 },
    );
    const assets = await environment.query<{ id: string }>(`select id from asset where visibility = 'timeline'`);
    await api.deleteAssets(assets.map(({ id }) => id));

    // kept, with what recovering the originals needs
    await eventually(async () => {
      await expect(environment.query(`select id from asset`)).resolves.toEqual([]);
      const originals = await environment.query<{ originalFileName: string; encryption: string }>(
        `select "originalFileName", encode(encryption, 'hex') as encryption from storage_deletion where "isOriginal"
         and "originalFileName" is not null order by "originalFileName"`,
      );
      expect(originals).toEqual(
        expect.arrayContaining([{ originalFileName: 'el_torcal_rocks.jpg', encryption: expect.any(String) }]),
      );
    });

    await environment.makeDeletionsDue();
    await server.stop();
    server = await ImmichServer.start(environment);

    await eventually(
      async () => {
        await expect(environment.query(`select key from storage_deletion`)).resolves.toEqual([]);
        await expect(environment.listBackend('originals')).resolves.toEqual([]);
        await expect(environment.listBackend('derived')).resolves.toEqual([]);
        await expect(listReplica('originals')).resolves.toEqual([]);
        await expect(environment.listLocalCopies()).resolves.toEqual([]);
        await expect(environment.listLocalCopies({ cache: true })).resolves.toEqual([]);
      },
      { timeout: 60_000 },
    );
  });
});

describe('without storage backends', () => {
  let environment: TestEnvironment;
  let server: ImmichServer;
  let api: Api;

  beforeAll(async () => {
    environment = await TestEnvironment.create();
    server = await ImmichServer.start(environment, { backends: false });
    api = await Api.signUpAdmin();
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') {
      printServerLogs(task.name, server);
    }
  });

  afterAll(async () => {
    await server?.stop();
    await environment?.destroy();
  });

  it('should keep uploads and thumbnails in the media location', async () => {
    const photo = await readFile(photoPath);
    const { id } = await api.upload(photoPath, photo);

    const original = await getOriginal(environment, id);
    expect(original).toEqual(
      expect.objectContaining({ backendId: 'media', key: expect.stringMatching(/^upload\//), size: null }),
    );
    await expect(readFile(original.originalPath)).resolves.toEqual(photo);

    const files = await eventually(async () => {
      const files = await getFiles(environment, id);
      expect(files).toHaveLength(2);
      return files;
    });
    for (const file of files) {
      expect(file.backendId).toBe('media');
      expect(file.path).toBe(join(environment.mediaLocation, file.key));
      await expect(stat(file.path)).resolves.toBeTruthy();
    }

    await expect(api.download(`/assets/${id}/original`)).resolves.toEqual({ status: 200, body: photo });
    await expect(environment.listStaging()).resolves.toEqual([]);
  });
});

describe('moving derived files made before a backend for derived files was configured', () => {
  let environment: TestEnvironment;
  let s3: S3Service;
  let server: ImmichServer;
  let api: Api;
  let userId: string;
  let photoId: string;
  let videoId: string;
  /**
  The SHA-1 of what the server served of each before the move: the same must be served after (compared by checksum:
  comparing megabytes byte by byte blocks the tests for seconds, past the server's keep-alive timeout)
  */
  const served = new Map<string, string>();
  const expectServedAsBefore = async () => {
    for (const path of Object.keys(paths())) {
      const { status, body } = await api.download(path);
      expect({ path, status, checksum: sha1(body) }).toEqual({ path, status: 200, checksum: served.get(path) });
    }
  };

  const originalsOnly = (): LocalBackend[] => [
    { id: 'originals', role: 'originals', s3: { service: s3, prefix: 'originals/' } },
  ];
  const withDerived = (): LocalBackend[] => [
    ...originalsOnly(),
    { id: 'derived', role: 'derived', s3: { service: s3, prefix: 'derived/' } },
  ];
  /** Every derived file: of assets (not sidecars), of people and the profile images */
  const getDerivedFiles = () =>
    environment.query<{ backendId: string; key: string; path: string; encryption: string | null }>(
      `select "backendId", key, path, encode(encryption, 'hex') as encryption from asset_file where type != 'sidecar'
       union all
       select f."backendId", f.key, u."profileImagePath", encode(f.encryption, 'hex')
       from user_profile_image_file f join "user" u on u.id = f."userId"`,
    );
  const paths = () => ({
    [`/assets/${photoId}/thumbnail`]: 'thumbnail',
    [`/assets/${photoId}/thumbnail?size=preview`]: 'preview',
    [`/assets/${videoId}/video/playback`]: 'encoded video',
    [`/users/${userId}/profile-image`]: 'profile image',
  });

  beforeAll(async () => {
    environment = await TestEnvironment.create();
    s3 = await S3Service.start(environment);
    await environment.writeBackends(originalsOnly());
    server = await ImmichServer.start(environment);
    api = await Api.signUpAdmin();
    ({
      body: { id: userId },
    } = await api.json<{ id: string }>('/users/me'));

    ({ id: photoId } = await api.upload(photoPath, await readFile(photoPath)));
    const { id: motionId } = await api.upload(motionPhotoPath, await readFile(motionPhotoPath));
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(await readFile(otherPhotoPath))]), 'profile.webp');
    await api.raw('/users/profile-image', { method: 'POST', body: form });
    await api.waitForIdleQueues({ timeout: 120_000 });
    [{ id: videoId }] = await environment.query<{ id: string }>(
      `select "livePhotoVideoId" as id from asset where id = $1`,
      [motionId],
    );
  });

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') {
      printServerLogs(task.name, server);
    }
  });

  afterAll(async () => {
    await server?.stop();
    s3?.stop();
    await environment?.destroy();
  });

  it('should keep derived files on the local disk while no backend is configured for them', async () => {
    const files = await getDerivedFiles();
    // thumbnail and preview of the photo, of the motion photo, its encoded video, the profile image
    expect(files).toHaveLength(6);
    for (const file of files) {
      expect(file.backendId).toBe('media');
      await expect(stat(file.path)).resolves.toBeTruthy();
    }
    for (const path of Object.keys(paths())) {
      const { status, body } = await api.download(path);
      expect(status, path).toBe(200);
      served.set(path, sha1(body));
    }
  });

  it('should keep using them once a backend is configured, and tell the admin they can be moved', async () => {
    await server.stop();
    await environment.writeBackends(withDerived(), { keepMasterKey: true });
    server = await ImmichServer.start(environment);

    await expect(getDerivedFiles()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ backendId: 'media' })]),
    );
    await expectServedAsBefore();
    const notification = await eventually(async () => {
      const { body } = await api.json<Array<{ title: string; description: string }>>('/notifications');
      const found = body.find(({ title }) => title === 'Derived files can be moved to their storage backend');
      expect(found).toBeDefined();
      return found!;
    });
    expect(notification.description).toMatch(/^6 thumbnails, previews, encoded videos and other derived files \(/);
    await expect(environment.listBackend('derived')).resolves.toEqual([]);
  });

  it('should move them to the backend with the migration job, encrypted, and remove them from the local disk', async () => {
    const before = await getDerivedFiles();

    const { status } = await api.json('/jobs/migration', { method: 'PUT', body: { command: 'start', force: false } });
    expect(status).toBe(200);
    await api.waitForIdleQueues({ timeout: 120_000 });

    const after = await getDerivedFiles();
    expect(after).toHaveLength(6);
    for (const file of after) {
      expect(file).toEqual(
        expect.objectContaining({ backendId: 'derived', key: uuid, encryption: expect.any(String) }),
      );
    }
    await expect(environment.listBackend('derived')).resolves.toEqual(
      after.map(({ key }) => key).toSorted((a, b) => a.localeCompare(b)),
    );
    for (const file of before) {
      await expect(stat(file.path)).rejects.toThrow('ENOENT');
    }
    await expectServedAsBefore();
  });

  it('should leave everything as it is when it runs again', async () => {
    const before = await getDerivedFiles();

    await api.json('/jobs/migration', { method: 'PUT', body: { command: 'start', force: false } });
    await api.waitForIdleQueues();

    await expect(getDerivedFiles()).resolves.toEqual(before);
    await expect(environment.listBackend('derived')).resolves.toHaveLength(6);
  });
});
