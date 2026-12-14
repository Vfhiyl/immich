import { statfs } from 'node:fs/promises';
import { StorageCore } from 'src/cores/storage.core.js';
import { asHumanReadable } from 'src/utils/bytes.js';
import { JobRetryLater, getJobRetryData } from 'src/utils/job-retry.js';

const GiB = 1024 ** 3;

/**
The space of the local disk left free whatever runs, for the database, the system and what Immich keeps there: a
twentieth of the filesystem, at least 2 GiB and at most 20 GiB. Fixed rather than configurable, as the margins of
memory are
*/
export const diskReserveOf = (total: number) => Math.min(Math.max(2 * GiB, total / 20), 20 * GiB);

export interface DiskSpace {
  /** What this process may still write (statfs(2): blocks available to unprivileged users) */
  available: number;
  total: number;
}

/** The space of the filesystem of the media location, where the files of jobs go (downloads, outputs) */
export const readMediaDiskSpace = async (path = StorageCore.getMediaLocation()): Promise<DiskSpace> => {
  const { bavail, blocks, bsize } = await statfs(path);
  return { available: bavail * bsize, total: blocks * bsize };
};

/** It did not fit in the space of the disk; what it needs and what there is */
export class DiskAdmissionDenied extends Error {
  constructor(
    public needed: number,
    public free: number,
  ) {
    super(`Waiting for disk space: needs ${asHumanReadable(needed)}, ${asHumanReadable(free)} can be used`);
    this.name = 'DiskAdmissionDenied';
  }
}

/**
Lets jobs write to the local disk only what fits: each says how much it is estimated to write (the original it
downloads, the file it makes) and starts only if that fits beside what the jobs that run were granted, with the reserve
left free. One that does not fit does not start, and does not hold back those after it that fit: a large video does
not keep small photos waiting. Unlike memory, a job that does not fit never starts, even when nothing else runs: the
disk would only fill up.

What fits is measured when nothing runs (the space available then, less the reserve), and lowered while some run if
other things (the database, uploads) take space meanwhile; the jobs that run are counted by their estimates.
*/
export class DiskAdmission {
  private granted = 0;
  private running = 0;
  private budget = 0;
  private waiting = new Set<() => void>();

  constructor(private readSpace: () => Promise<DiskSpace> = readMediaDiskSpace) {}

  /** The release of `bytes` granted now, or what there is if they do not fit */
  async tryAcquire(bytes: number): Promise<{ release: () => void } | { free: number }> {
    const { available, total } = await this.readSpace();
    const free = Math.max(0, available - diskReserveOf(total));
    // (the space read is taken at once: no await between reading and granting)
    this.budget = this.running === 0 ? free : Math.min(this.budget, this.granted + free);
    if (this.granted + bytes > this.budget) {
      return { free: Math.max(0, this.budget - this.granted) };
    }

    this.running++;
    this.granted += bytes;
    let released = false;
    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.running--;
      this.granted -= bytes;
      for (const waiting of this.waiting) {
        waiting();
      }
    };
    return { release };
  }

  /** Resolves when a job gives back its space, or after `ms` */
  waitForRelease(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting.add(done);
    });
  }

  /** Whether the disk is (nearly) full: less than the reserve is available */
  async isFull() {
    const { available, total } = await this.readSpace();
    return available < diskReserveOf(total);
  }

  get state() {
    return { running: this.running, granted: this.granted, budget: this.budget };
  }
}

/** The disk of this process, shared by its jobs */
export const localDiskAdmission = new DiskAdmission();

/** How long a job waits for others to give back space before it lets the next job of its queue run */
const DISK_WAIT_MS = 30 * 1000;
/** When a job put back for disk space is taken again */
export const DISK_RETRY_DELAY_MS = 10 * 60 * 1000;

/**
Waits until `bytes` may be written to the local disk; the space is given back when the result is disposed. In a job,
waits up to DISK_WAIT_MS, then puts the job back in its queue for DISK_RETRY_DELAY_MS (JobRetryLater, not an attempt
on its file), without holding back the other jobs of its queue. Outside of a job (the api), nothing is waited for
*/
export const admitDiskWrite = async (
  bytes: number,
  admission: DiskAdmission = localDiskAdmission,
): Promise<AsyncDisposable> => {
  const job = getJobRetryData();
  if (!job || bytes <= 0) {
    return { [Symbol.asyncDispose]: () => Promise.resolve() };
  }

  const since = job.diskWaitingSince ?? Date.now();
  const deadline = Date.now() + DISK_WAIT_MS;
  for (;;) {
    const result = await admission.tryAcquire(bytes);
    if ('release' in result) {
      return { [Symbol.asyncDispose]: () => Promise.resolve(result.release()) };
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new JobRetryLater(new DiskAdmissionDenied(bytes, result.free).message, DISK_RETRY_DELAY_MS, {
        diskWaitingSince: since,
        diskNeeded: bytes,
      });
    }
    await admission.waitForRelease(left);
  }
};

/**
A job that failed as the disk filled up (a program, like ffmpeg, that tells it in words of its own) is put back for
later, as one that did not fit (admitDiskWrite): not an attempt on its file. Returns the error to throw instead, if the
disk is (nearly) full now; check before the files it wrote are removed
*/
export const retryLaterIfDiskFull = async (
  error: Error,
  admission: DiskAdmission = localDiskAdmission,
): Promise<Error> => {
  const job = getJobRetryData();
  if (!job || !(await admission.isFull().catch(() => false))) {
    return error;
  }
  return new JobRetryLater(`The disk filled up: ${error.message}`, DISK_RETRY_DELAY_MS, {
    diskWaitingSince: job.diskWaitingSince ?? Date.now(),
  });
};

/**
What encoding a video is estimated to write: its original, scaled by the pixels of the target resolution over those of
the video (encoding at a lower resolution writes about as much less), no more than the original. Rough: a codec that
compresses less (H.264 for HEVC) writes more, and the disk filling up meanwhile is told apart (retryLaterIfDiskFull)
*/
export const estimateTranscodeOutput = ({
  originalSize,
  width,
  height,
  targetResolution,
}: {
  originalSize: number;
  width: number;
  height: number;
  targetResolution: string;
}) => {
  const target = Number.parseInt(targetResolution);
  const shortSide = Math.min(width, height);
  const scale = Number.isFinite(target) && shortSide > 0 ? Math.min(1, (target / shortSide) ** 2) : 1;
  return Math.ceil(originalSize * scale);
};
