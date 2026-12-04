import express from 'express';
import { request } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { CacheControl } from 'src/enum.js';
import { BlobStore } from 'src/repositories/blob-store.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ImmichFileResponse, parseRange, sendFile } from 'src/utils/file.js';

describe(parseRange.name, () => {
  it.each([
    ['no header', undefined, null],
    ['a whole range', 'bytes=0-99', { start: 0, end: 99 }],
    ['an open range', 'bytes=100-', { start: 100, end: 999 }],
    ['a suffix range', 'bytes=-100', { start: 900, end: 999 }],
    ['a suffix longer than the blob', 'bytes=-5000', { start: 0, end: 999 }],
    ['an end past the last byte', 'bytes=990-5000', { start: 990, end: 999 }],
    ['several ranges, which may be answered with the whole blob', 'bytes=0-1,5-6', null],
    ['another unit', 'items=0-1', null],
    ['no bounds at all', 'bytes=-', null],
  ])('should handle %s', (_, header, expected) => {
    expect(parseRange(header, 1000)).toEqual(expected);
  });

  it.each([
    ['a start past the last byte', 'bytes=1000-'],
    ['an end before the start', 'bytes=10-5'],
    ['an empty suffix', 'bytes=-0'],
  ])('should reject %s', (_, header) => {
    expect(parseRange(header, 1000)).toBe('unsatisfiable');
  });

  it('should reject any range of an empty blob', () => {
    expect(parseRange('bytes=-1', 0)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-', 0)).toBe('unsatisfiable');
  });
});

// a video on a store, and the response that sends it
const video = () => {
  const stream = new Readable({ read() {} });
  stream.push(Buffer.alloc(1024));
  return stream;
};
const file = (get: BlobStore['get']) =>
  new ImmichFileResponse({
    path: 'upload/video.mp4',
    blob: { store: { get } as unknown as BlobStore, key: 'video', expect: { size: 100 * 1024 * 1024 } },
    contentType: 'video/mp4',
    cacheControl: CacheControl.None,
  });

describe(sendFile.name, () => {
  const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn(), log: vi.fn() };
  beforeEach(() => vi.clearAllMocks());

  it('should not read a blob for a client that went away', async () => {
    const get = vi.fn();
    const res = {
      req: { headers: {}, method: 'GET' },
      destroyed: true,
      header: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn(),
      end: vi.fn(),
    };
    await sendFile(res as never, vi.fn(), () => file(get), logger as unknown as LoggingRepository);
    expect(get).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('should close the read of a blob when the client goes away while the store answers', async () => {
    const stream = video();
    const streamClosed = new Promise((resolve) => stream.once('close', resolve));
    let gone!: () => void;
    const clientGone = new Promise<void>((resolve) => (gone = resolve));
    const app = express();
    app.get('/video', (req, res, next) => {
      res.once('close', gone);
      void sendFile(
        res,
        next,
        () =>
          file(async () => {
            // the store answers after the client left
            req.socket.destroy();
            await clientGone;
            return stream;
          }),
        logger as unknown as LoggingRepository,
      );
    });
    const server = app.listen(0);
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolve) =>
        request({ port, path: '/video' })
          .on('error', () => resolve())
          .end(),
      );
      await streamClosed;
      expect(stream.destroyed).toBe(true);
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});
