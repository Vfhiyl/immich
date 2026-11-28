import { expect, test, type BrowserContext } from '@playwright/test';
import { access, readFile } from 'node:fs/promises';
import { Api, ImmichServer, TestEnvironment } from 'src/storage-backends.js';

// the log a user sends from the app: a file on the server's disk, listed for the admin with its path, and deleted there
test.describe('logs sent from the app', () => {
  test.describe.configure({ mode: 'serial' });

  let environment: TestEnvironment;
  let server: ImmichServer;
  let api: Api;

  const signIn = (context: BrowserContext) => {
    const cookie = { domain: 'localhost', path: '/', expires: 2_058_028_213, secure: false, sameSite: 'Lax' as const };
    return context.addCookies([
      { ...cookie, name: 'immich_access_token', value: api.token, httpOnly: true },
      { ...cookie, name: 'immich_auth_type', value: 'password', httpOnly: true },
      { ...cookie, name: 'immich_is_authenticated', value: 'true', httpOnly: false },
    ]);
  };

  test.beforeAll(async () => {
    environment = await TestEnvironment.create({ web: true });
    server = await ImmichServer.start(environment, { backends: false });
    api = await Api.signUpAdmin();
  });

  test.afterAll(async () => {
    await server?.stop();
    await environment?.destroy();
  });

  test.afterEach(() => {
    const { status, expectedStatus, title } = test.info();
    if (status !== expectedStatus) {
      console.log(`Server output for "${title}":\n${server?.logs.split('\n').slice(-40).join('\n')}`);
    }
  });

  test('keeps the log on the disk, lists it with its path and deletes it', async ({ context, page }) => {
    // as the app sends it after a crash
    const sent = await api.json('/app-logs', {
      method: 'POST',
      body: { reason: 'crash', device: 'Google Pixel 8 (Android 15)', appVersion: '3.4.2-1', log: 'the last lines' },
    });
    expect(sent.status).toBe(204);
    // too large for the server
    const tooLarge = await api.json('/app-logs', {
      method: 'POST',
      body: { reason: 'manual', log: 'x'.repeat(8 * 1024 * 1024 + 1) },
    });
    expect(tooLarge.status).toBe(400);

    const { body: logs } =
      await api.json<Array<{ path: string; userEmail: string; reason: string }>>('/admin/app-logs');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ userEmail: 'admin@immich.cloud', reason: 'crash' });
    const path = logs[0].path;
    expect(path.startsWith(environment.mediaLocation)).toBe(true);
    const content = await readFile(path, 'utf8');
    expect(content).toContain('User: Admin <admin@immich.cloud>');
    expect(content).toContain('Device: Google Pixel 8 (Android 15)');
    expect(content).toContain('the last lines');

    await signIn(context);
    await page.goto('/admin/server-status');
    const section = page.getByTestId('app-logs');
    await expect(section).toContainText('after a crash');
    await expect(section).toContainText('admin@immich.cloud');
    await expect(section).toContainText('Google Pixel 8 (Android 15) · 3.4.2-1');
    await expect(page.getByTestId('app-log-path')).toHaveText(path);

    await section.getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Confirm' }).click();
    await expect(section).toContainText('No user sent a log yet.');
    await expect(access(path)).rejects.toThrow();
  });
});
