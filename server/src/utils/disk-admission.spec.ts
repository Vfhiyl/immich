import { describe, expect, it, vi } from 'vitest';
import { DiskAdmission, admitDiskWrite, diskReserveOf, estimateTranscodeOutput } from 'src/utils/disk-admission.js';
import { JobRetryLater, getJobRetryData, withJobRetryData } from 'src/utils/job-retry.js';

const GiB = 1024 ** 3;

/** A disk of 100 GiB (5 GiB of it reserved) with `available` left, which a test changes */
const disk = (available: number) => {
  const space = { available, total: 100 * GiB };
  return { space, admission: new DiskAdmission(() => Promise.resolve({ ...space })) };
};

describe('diskReserveOf', () => {
  it('should keep a twentieth of the disk free, at least 2 GiB and at most 20 GiB', () => {
    expect(diskReserveOf(10 * GiB)).toBe(2 * GiB);
    expect(diskReserveOf(100 * GiB)).toBe(5 * GiB);
    expect(diskReserveOf(4000 * GiB)).toBe(20 * GiB);
  });
});

describe(DiskAdmission.name, () => {
  it('should not let a job that does not fit hold back the next ones that fit', async () => {
    // 5 GiB reserved: 1 GiB can be written
    const { admission } = disk(6 * GiB);

    await expect(admission.tryAcquire(2 * GiB)).resolves.toEqual({ free: 1 * GiB });
    const small = await admission.tryAcquire(GiB / 2);
    expect(small).toHaveProperty('release');
    const other = await admission.tryAcquire(GiB / 2);
    expect(other).toHaveProperty('release');
    // full now
    await expect(admission.tryAcquire(1)).resolves.toEqual({ free: 0 });
  });

  it('should never start a job that does not fit, even when nothing else runs', async () => {
    const { admission } = disk(6 * GiB);

    await expect(admission.tryAcquire(2 * GiB)).resolves.toEqual({ free: 1 * GiB });
    expect(admission.state.running).toBe(0);
  });

  it('should give the space back once a job ends, for the next', async () => {
    const { space, admission } = disk(6 * GiB);
    const first = (await admission.tryAcquire(GiB)) as { release: () => void };
    // what it wrote meanwhile is counted once: by its grant, not again by what the disk has left
    space.available -= GiB / 2;
    await expect(admission.tryAcquire(1)).resolves.toEqual({ free: 0 });

    first.release();
    space.available += GiB / 2;
    await expect(admission.tryAcquire(GiB)).resolves.toHaveProperty('release');
  });

  it('should count what others take meanwhile (the database, uploads)', async () => {
    // 3 GiB can be written, 1 GiB of it granted
    const { space, admission } = disk(8 * GiB);
    await admission.tryAcquire(GiB);
    // the database grew by 2.5 GiB: what is left for jobs is what it did not take
    space.available -= 2.5 * GiB;

    await expect(admission.tryAcquire(GiB)).resolves.toEqual({ free: 0.5 * GiB });
  });
});

describe(admitDiskWrite.name, () => {
  it('should put a job back for later when its space is not there, and not wait outside of jobs', async () => {
    vi.useFakeTimers();
    const { admission } = disk(6 * GiB);

    const outside = await admitDiskWrite(10 * GiB, admission);
    await outside[Symbol.asyncDispose]();

    const waiting = withJobRetryData({}, () => admitDiskWrite(2 * GiB, admission));
    const rejected = expect(waiting).rejects.toBeInstanceOf(JobRetryLater);
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    vi.useRealTimers();
  });

  it('should keep when a job began to wait, and what it waits for', async () => {
    vi.useFakeTimers();
    const { admission } = disk(6 * GiB);
    const waiting = withJobRetryData({ diskWaitingSince: 1000 }, async () => {
      expect(getJobRetryData()?.diskWaitingSince).toBe(1000);
      return admitDiskWrite(2 * GiB, admission);
    });
    const caught = waiting.catch((error: JobRetryLater) => error);
    await vi.advanceTimersByTimeAsync(30_000);

    const error = await caught;
    expect(error).toBeInstanceOf(JobRetryLater);
    expect((error as JobRetryLater).data).toEqual({ diskWaitingSince: 1000, diskNeeded: 2 * GiB });
    vi.useRealTimers();
  });

  it('should start a job that waits once another gives its space back', async () => {
    const { admission } = disk(7 * GiB);
    const first = await withJobRetryData({}, () => admitDiskWrite(GiB, admission));

    const second = withJobRetryData({}, () => admitDiskWrite(GiB, admission));
    await first[Symbol.asyncDispose]();

    await expect(second).resolves.toBeDefined();
  });
});

describe('estimateTranscodeOutput', () => {
  it('should scale the original by the pixels of the target resolution, no more than the original', () => {
    const original = { originalSize: 900_000_000, width: 1920, height: 1080 };
    expect(estimateTranscodeOutput({ ...original, targetResolution: '720' })).toBe(400_000_000);
    expect(estimateTranscodeOutput({ ...original, targetResolution: '2160' })).toBe(900_000_000);
    expect(estimateTranscodeOutput({ ...original, targetResolution: 'original' })).toBe(900_000_000);
  });
});
