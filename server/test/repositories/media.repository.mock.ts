import { Mocked, vitest } from 'vitest';
import { MediaRepository } from 'src/repositories/media.repository.js';
import type { RepositoryInterface } from 'src/types.js';

export const newMediaRepositoryMock = (): Mocked<RepositoryInterface<MediaRepository>> => {
  return {
    generateThumbnail: vitest.fn().mockImplementation(() => Promise.resolve()),
    writeExif: vitest.fn().mockImplementation(() => Promise.resolve()),
    copyTagGroup: vitest.fn().mockImplementation(() => Promise.resolve()),
    generateThumbhash: vitest.fn().mockResolvedValue(Buffer.from('')),
    decodeImage: vitest.fn().mockResolvedValue({ data: Buffer.from(''), info: {} }),
    releaseImage: vitest.fn().mockResolvedValue(undefined),
    admitImage: vitest.fn().mockResolvedValue({ [Symbol.asyncDispose]: () => Promise.resolve() }),
    admitVideo: vitest.fn().mockResolvedValue({ [Symbol.asyncDispose]: () => Promise.resolve() }),
    admitVideoPreview: vitest.fn().mockResolvedValue({ [Symbol.asyncDispose]: () => Promise.resolve() }),
    fitThreads: vitest.fn().mockResolvedValue(1),
    shrinkImage: vitest.fn().mockResolvedValue({ data: Buffer.from(''), info: {} }),
    extract: vitest.fn().mockResolvedValue(null),
    probe: vitest.fn(),
    getFfmpeg: vitest
      .fn()
      .mockResolvedValue({ version: '8.1.3-Jellyfin', filters: new Set(['tonemapx', 'zscale', 'tonemap']) }),
    probePackets: vitest.fn().mockResolvedValue({
      totalDuration: 0,
      packetCount: 0,
      outputFrames: 0,
      keyframePts: [],
      keyframeAccDuration: [],
      keyframeOwnDuration: [],
    }),
    transcode: vitest.fn(),
    getImageMetadata: vitest.fn(),
  };
};
