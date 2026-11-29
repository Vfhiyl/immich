import { describe, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { page } from 'vitest/browser';
import ObtainiumConfigModal from './ObtainiumConfigModal.svelte';

// what Obtainium reads from the link: the app as JSON, its settings as JSON in it
const readLink = (href: string) => {
  const url = new URL(href);
  expect(url.origin + url.pathname).toBe('https://apps.obtainium.imranr.dev/redirect');
  const target = url.searchParams.get('r')!;
  expect(target.startsWith('obtainium://app/')).toBe(true);
  const app = JSON.parse(target.slice('obtainium://app/'.length));
  return { app, settings: JSON.parse(app.additionalSettings) };
};

describe('ObtainiumConfigModal component', () => {
  test("links Obtainium to the releases of this build's app, the newest each time", async () => {
    await render(ObtainiumConfigModal, { props: { onClose: vi.fn() } });

    const link = page.getByRole('link', { name: 'Get it on Obtainium' });
    await expect.element(link).toBeVisible();
    const { app, settings } = readLink(link.element().getAttribute('href')!);

    expect(app).toMatchObject({ id: 'app.alextran.immich', url: 'https://github.com/Vfhiyl/immich' });
    expect(settings).toMatchObject({ includePrereleases: false, fallbackToOlderReleases: true, trackOnly: false });

    // the APK the release workflow names (android.yml), not the other files of the repository's releases
    const apk = new RegExp(settings.apkFilterRegEx);
    expect(apk.test('immich-3.4.2-1-android-arm64.apk')).toBe(true);
    expect(apk.test('immich-3.4.2-12-android-arm64.apk')).toBe(true);
    expect(apk.test('immich-3.4.2-1-android-arm64.apk.sha256')).toBe(false);
    expect(apk.test('immich-native-8.18.7-1-linux-x64.tar.gz')).toBe(false);
    expect(apk.test('app-arm64-v8a-release.apk')).toBe(false);

    // the version, as Obtainium takes it from the tag (the whole match), is the app's version name
    const [version] = 'app-3.4.2-12'.match(new RegExp(settings.versionExtractionRegEx))!;
    expect(settings.matchGroupToUse).toBe('');
    expect(version).toBe('3.4.2-12');
    expect(settings.versionDetection).toBe(true);
  });
});
