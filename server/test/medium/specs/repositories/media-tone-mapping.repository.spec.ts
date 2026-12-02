import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { defaults } from 'src/dtos/config.dto.js';
import { TranscodeTarget } from 'src/enum.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import {
  ThumbnailConfig,
  getSoftwareToneMapper,
  setSoftwareToneMapper,
  type SoftwareToneMapper,
} from 'src/utils/media.js';
import { automock } from 'test/utils.js';

// the ffmpeg the server runs (server/bin/install-ffmpeg: jellyfin-ffmpeg, as in Immich's images), before PATH's, as the
// server puts it (main.ts)
const installed = join(import.meta.dirname, '../../../../native/ffmpeg');

/** The mean saturation (max - min of the channels, 0 to 255) of an image of 3 channels, and the image */
const read = async (path: string) => {
  const { data } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let saturation = 0;
  for (let index = 0; index < data.length; index += 3) {
    saturation += Math.max(data[index], data[index + 1], data[index + 2]);
    saturation -= Math.min(data[index], data[index + 1], data[index + 2]);
  }
  return { data, saturation: saturation / (data.length / 3) };
};

describe('tone mapping of HDR video', () => {
  const path = process.env.PATH;
  let directory: string;
  let sut: MediaRepository;

  beforeAll(() => {
    if (!existsSync(join(installed, 'ffmpeg'))) {
      throw new Error(`No ffmpeg in ${installed}: install it with server/bin/install-ffmpeg`);
    }
    process.env.PATH = `${installed}:${path}`;
    directory = mkdtempSync(join(tmpdir(), 'immich-tone-mapping-'));
    // colour bars in HLG (as phones film HDR video, and Dolby Vision 8.4) and in PQ (HDR10), 10 bits of HEVC
    for (const transfer of ['arib-std-b67', 'smpte2084']) {
      const filter = `zscale=tin=bt709:t=${transfer}:pin=bt709:p=bt2020:min=bt709:m=bt2020nc:npl=203,format=yuv420p10le`;
      const params = `colorprim=bt2020:transfer=${transfer}:colormatrix=bt2020nc:log-level=error`;
      const bars = 'smptehdbars=size=640x360:rate=30:duration=2';
      const output = join(directory, `${transfer}.mp4`);
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        bars,
        '-vf',
        filter,
        '-c:v',
        'libx265',
        '-x265-params',
        params,
        output,
      ]);
    }
    // eslint-disable-next-line no-sparse-arrays
    sut = new MediaRepository(automock(LoggingRepository, { args: [, { getEnv: () => ({}) }], strict: false }));
  });

  afterAll(() => {
    process.env.PATH = path;
    setSoftwareToneMapper('tonemapx');
    rmSync(directory, { recursive: true, force: true });
  });

  it("should find jellyfin-ffmpeg's tonemapx in the ffmpeg installed", async () => {
    const ffmpeg = await sut.getFfmpeg();

    expect(ffmpeg?.version).toContain('Jellyfin');
    expect(getSoftwareToneMapper(ffmpeg!.filters)).toBe('tonemapx');
  });

  it.each([
    { transfer: 'arib-std-b67', within: 8 },
    { transfer: 'smpte2084', within: 4 },
  ])(
    "should make the colours of tonemapx with FFmpeg's filters, and washed out ones without tone mapping ($transfer)",
    async ({ transfer, within }) => {
      const clip = join(directory, `${transfer}.mp4`);
      const { videoStreams, format } = await sut.probe(clip);
      const thumbnail = async (mapper: SoftwareToneMapper) => {
        setSoftwareToneMapper(mapper);
        const command = ThumbnailConfig.create({ ...defaults.ffmpeg, targetResolution: '250' }).getCommand(
          TranscodeTarget.Video,
          videoStreams[0],
          undefined,
          format,
        );
        const output = join(directory, `${transfer}-${mapper}.png`);
        await sut.transcode(clip, output, command);
        return read(output);
      };

      const tonemapx = await thumbnail('tonemapx');
      const zscale = await thumbnail('zscale');
      const none = await thumbnail('none');

      // the same picture, within a few levels of 255 on average
      expect(zscale.data).toHaveLength(tonemapx.data.length);
      let difference = 0;
      for (const [index, value] of tonemapx.data.entries()) {
        difference += Math.abs(value - zscale.data[index]);
      }
      expect(difference / tonemapx.data.length).toBeLessThan(within);
      // shown as if it were not HDR: other colours, far off
      let off = 0;
      for (const [index, value] of tonemapx.data.entries()) {
        off += Math.abs(value - none.data[index]);
      }
      expect(off / tonemapx.data.length).toBeGreaterThan(2 * within);
    },
  );
});
