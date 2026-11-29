import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Api,
  FakeMachineLearning,
  ImmichServer,
  TestEnvironment,
  eventually,
  testAssetDir,
} from 'src/storage-backends.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const photoPath = join(testAssetDir, 'formats/jpg/el_torcal_rocks.jpg');

// the machine learning service runs out of memory on a photo: its worker is killed, and the service tells which
// request it was running (machine-learning/immich_ml/deaths.py). The photo fails as needing more memory than there is,
// counts as an attempt on it, and the jobs page tells it; the service is not taken for being away
describe('machine learning running out of memory', () => {
  let environment: TestEnvironment;
  let server: ImmichServer;
  let ml: FakeMachineLearning;
  let api: Api;

  beforeAll(async () => {
    ml = await FakeMachineLearning.start();
    // on another machine, of 4 cores
    ml.resources = { memory: { used: 1024 ** 3, limit: 8 * 1024 ** 3, source: 'cgroup2' }, pressure: null, cores: 4 };
    ml.killedFor.add('ViT-B-32__openai');
    environment = await TestEnvironment.create({ configFile: false });
    server = await ImmichServer.start(environment, { backends: false });
    api = await Api.signUpAdmin();
    const { body } = await api.json<Record<string, Record<string, unknown>>>('/system-config');
    const machineLearning = body.machineLearning as Record<string, Record<string, unknown>>;
    await api.json('/system-config', {
      method: 'PUT',
      body: {
        ...body,
        newVersionCheck: { ...body.newVersionCheck, enabled: false },
        reverseGeocoding: { ...body.reverseGeocoding, enabled: false },
        machineLearning: {
          ...machineLearning,
          enabled: true,
          urls: [ml.url],
          clip: { ...machineLearning.clip, enabled: true, modelName: 'ViT-B-32__openai' },
          facialRecognition: { ...machineLearning.facialRecognition, enabled: false },
          ocr: { ...machineLearning.ocr, enabled: false },
        },
      },
    });
  }, 120_000);

  afterEach(({ task }) => {
    if (task.result?.state === 'fail') {
      console.log(`Server output for "${task.name}":\n${server?.logs.split('\n').slice(-80).join('\n')}`);
    }
  });

  afterAll(async () => {
    await server?.stop();
    await ml?.stop();
    await environment?.destroy();
  });

  it('should fail the photo as out of memory, not the service as away', async () => {
    const { id } = await api.upload(photoPath, await readFile(photoPath));

    const [failure] = await eventually(
      async () => {
        const rows = await environment.query<{ category: string; error: string }>(
          `select category, error from job_failure_log where "jobName" = 'SmartSearch' and "assetId" = $1`,
          [id],
        );
        expect(rows.length).toBeGreaterThan(0);
        return rows;
      },
      { timeout: 90_000 },
    );
    expect(failure.category).toBe('out_of_memory');
    expect(failure.error).toContain('killed as memory ran out');

    // an attempt on the photo, held back after a few, as files that fail are
    const [attempts] = await environment.query<{ attempts: number }>(
      `select attempts from asset_job_failure where "assetId" = $1 and "jobName" = 'SmartSearch'`,
      [id],
    );
    expect(attempts.attempts).toBeGreaterThanOrEqual(1);

    // the jobs page tells that the background work ran out of memory
    const { body } = await api.json<{ memoryKills: { lastWeek: number } }>('/admin/resources');
    expect(body.memoryKills.lastWeek).toBeGreaterThanOrEqual(1);

    // the service answers what it can: a search works
    ml.killedFor.clear();
    const search = await api.json('/search/smart', { method: 'POST', body: { query: 'rocks' } });
    expect(search.status).toBe(200);
  }, 150_000);
});
