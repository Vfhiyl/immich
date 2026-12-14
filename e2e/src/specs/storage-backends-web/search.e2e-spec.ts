import { expect, test, type BrowserContext } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Api,
  eventually,
  FakeMachineLearning,
  ImmichServer,
  testAssetDir,
  TestEnvironment,
} from 'src/storage-backends.js';

// searching a text in every way, in a browser: the photos with it (here in their file name) first, then those it
// describes (smart search), under their titles, one viewer across both
const photoPath = join(testAssetDir, 'metadata/faces/portrait.jpg');
const search = (text: string) => `/search?query=${encodeURIComponent(JSON.stringify({ all: text }))}`;

test.describe('search in every way', () => {
  test.describe.configure({ mode: 'serial' });

  let environment: TestEnvironment;
  let server: ImmichServer;
  let ml: FakeMachineLearning;
  let api: Api;
  let named: string;
  let described: string;

  const signIn = (context: BrowserContext) => {
    const cookie = { domain: 'localhost', path: '/', expires: 2_058_028_213, secure: false, sameSite: 'Lax' as const };
    return context.addCookies([
      { ...cookie, name: 'immich_access_token', value: api.token, httpOnly: true },
      { ...cookie, name: 'immich_auth_type', value: 'password', httpOnly: true },
      { ...cookie, name: 'immich_is_authenticated', value: 'true', httpOnly: false },
    ]);
  };

  test.beforeAll(async () => {
    ml = await FakeMachineLearning.start();
    environment = await TestEnvironment.create({ web: true, configFile: false });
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

    // 12 photos, as their embeddings are made (the fake service gives every text and photo the same)
    const ids: string[] = [];
    for (let index = 0; index < 12; index++) {
      const { id } = await api.upload(
        photoPath,
        Buffer.concat([await readFile(photoPath), Buffer.from(String(index))]),
      );
      ids.push(id);
    }
    await eventually(
      async () => {
        const rows = await environment.query(`select 1 from smart_search`);
        expect(rows).toHaveLength(12);
      },
      { timeout: 90_000 },
    );
    [named, described] = ids;
    // one with the text in its file name; one about the text (the direction of the fake service's embeddings), the others
    // about something else each, away from it (below the line of the model); no bias, which the same embedding of every
    // word of the bank would make the same
    await environment.query(`update asset set "originalFileName" = 'kite festival.jpg' where id = $1`, [named]);
    await environment.query(
      `update smart_search set bias = 0, embedding = case when "assetId" = $1
         then (select array_agg(case when i = 97 then 1 else 0.01 end order by i) from generate_series(0, 511) i)::real[]::vector
         else (select array_agg(case when i = 200 + n then 1 else -0.05 end order by i) from generate_series(0, 511) i)::real[]::vector
       end
       from (select "assetId" as id, row_number() over (order by "assetId") as n from smart_search) numbered
       where numbered.id = smart_search."assetId"`,
      [described],
    );
  });

  test.afterAll(async () => {
    await server?.stop();
    await ml?.stop();
    await environment?.destroy();
  });

  test.afterEach(() => {
    const { status, expectedStatus, title } = test.info();
    if (status !== expectedStatus) {
      console.log(`Server output for "${title}":\n${server?.logs.split('\n').slice(-40).join('\n')}`);
    }
  });

  test('shows the photos with the text, then those it describes, under their titles', async ({ context, page }) => {
    await signIn(context);
    await page.goto(search('kite'));

    const text = page.locator('section:has(> h2:text-is("Containing the text"))');
    const visual = page.locator('section:has(> h2:text-is("Showing what you described"))');
    await expect(text.locator('[data-asset]')).toHaveCount(1);
    await expect(text.locator(`[data-asset="${named}"]`)).toBeVisible();
    await expect(visual.locator('[data-asset]')).toHaveCount(1);
    await expect(visual.locator(`[data-asset="${described}"]`)).toBeVisible();

    // one viewer for both: from the last of the first section to the first of the next
    await text.locator(`[data-asset="${named}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/search/photos/${named}`));
    await page.getByRole('button', { name: 'View next asset' }).click();
    await expect(page).toHaveURL(new RegExp(`/search/photos/${described}`));
  });

  test('shows the less relevant photos after them, on request', async ({ context, page }) => {
    await signIn(context);
    await page.goto(search('kite'));

    const less = page.locator('section:has(> h2:text-is("Less like what you described"))');
    await expect(page.locator(`[data-asset="${described}"]`)).toBeVisible();
    await expect(less).toBeHidden();
    await page.getByRole('button', { name: 'Show less relevant results' }).click();

    // the other 10, once each, after those that match
    await expect(less.locator('[data-asset]')).toHaveCount(10);
    await expect(page.locator('[data-asset]')).toHaveCount(12);
    await expect(page.getByRole('button', { name: 'Show less relevant results' })).toBeHidden();
  });

  test('shows only the photos with a quoted text', async ({ context, page }) => {
    await signIn(context);
    await page.goto(search('"kite"'));

    await expect(page.locator(`[data-asset="${named}"]`)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Containing the text' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Showing what you described' })).toBeHidden();
    await expect(page.locator('[data-asset]')).toHaveCount(1);
  });

  test('lists the categories of the photos to explore, and shows the photos of one', async ({ context, page }) => {
    await signIn(context);
    // three photos of cats, one surely, as the heads of the model would tell (the fake service's embeddings are not)
    const rows = await environment.query<{ assetId: string }>(`select "assetId" from smart_search limit 3`);
    const cats = rows.map(({ assetId }) => assetId);
    await environment.query(`update smart_search set categories = '{}', "sureCategories" = '{}'`);
    await environment.query(
      `update smart_search set categories = $3::varchar[],
         "sureCategories" = case when "assetId" = $1 then $3::varchar[] else '{}'::varchar[] end
       where "assetId" = any($2::uuid[])`,
      [cats[0], cats, ['cat']],
    );

    await page.goto('/explore');
    const section = page.getByTestId('explore-categories');
    await expect(section.getByText('Things')).toBeVisible();
    await section.getByText('Cats · 3').click();

    // a page of its own: its name, how many, its photos as a timeline
    await expect(page).toHaveURL(/\/categories\/cat$/);
    await expect(page.getByText('Cats', { exact: true })).toBeVisible();
    await expect(page.getByText('3 items')).toBeVisible();
    await expect(page.locator('[data-asset-id]')).toHaveCount(3);
    for (const id of cats) {
      await expect(page.locator(`[data-asset-id="${id}"]`)).toBeVisible();
    }

    // and all the categories
    await page.goto('/explore');
    await section.getByText('View all').click();
    await expect(page).toHaveURL(/\/categories$/);
    await expect(page.getByTestId('categories').getByText('Cats')).toBeVisible();
  });
});
