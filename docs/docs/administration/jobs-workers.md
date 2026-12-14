# Jobs and Workers

## Workers

### Architecture

The `immich-server` container contains multiple workers:

- `api`: responds to API requests for data and files for the web and mobile app.
- `microservices`: handles most other work, such as thumbnail generation and video encoding, in the form of _jobs_. Simply put, a job is a request to process data in the background.

Each worker runs in a process of its own. When the `microservices` worker crashes, for example because the server ran out of memory, the `api` worker goes on serving the web and mobile app, and the `microservices` worker starts again after a second, waiting twice as long after each crash in a row, up to a minute. On Linux the `microservices` worker raises its [OOM score](https://man7.org/linux/man-pages/man5/proc_pid_oom_score_adj.5.html) (`oom_score_adj` 500), which the programs it runs (ffmpeg, exiftool) inherit, so that when memory runs out the kernel stops background work rather than the `api` worker.

When the supervisor process is gone (killed, or crashed), the `api` and `microservices` workers end too, rather than going on alone.

### Memory of heavy work

Each queue has its own concurrency, but the heavy work of all of them (decoding a photo to make its preview, thumbnail and full-size image, and running ffmpeg for videos) starts only when the memory it is estimated to take is available beside what already runs. The estimates are by format and size, measured for this version: a 48 MP photo of a phone takes some 70 MB, a 20 MP AVIF of 10 bits some 360 MB, a camera RAW file decoded at full size some 13 bytes a pixel, and a 4K video some 120 to 250 MB for each ffmpeg with one thread. When there is not enough memory the work waits, a thumbnail of a person (someone is looking at it) and the files of a new upload before the rest; work that does not fit does not hold back smaller work behind it, which starts meanwhile. A job that waits for memory for 30 seconds is put back in its queue for a minute, so that the next job of its queue runs instead; once it has waited 10 minutes in all, no other work passes it any more, and it runs as soon as it fits. Work too large for the memory there is runs when nothing else does. So several large files at once no longer run the server out of memory, whatever the concurrency set, and a larger machine runs more at once.

On a machine with less memory than [needed](/install/requirements), the server runs on swap: give it swap so that memory and swap together reach what is needed (for example 1 GB of memory and at least 5 GB of swap). The heavy work still starts one at a time as its memory is there, and pages it does not use often go to swap; it is slower, but it goes on. The welcome page and the Jobs page tell the memory and swap of the server (of its container, when it has a limit), and how much swap to add.

When the background work runs out of memory nevertheless (the kernel kills the background worker or a program of a job, or counts processes it killed for memory in the container of the server), the server starts it again, and the Jobs page tells how many times it happened in the last 7 days; the admin gets a notification at most once a day.

With the _threads_ of video transcoding set to 0 (automatic), ffmpeg uses as many threads as there are cores and as fit in the memory there is, each of them taking some memory for the frames it works on. ffmpeg decodes with as many threads as it encodes with (before, it decoded with one thread for each core, whatever the setting: a 4K video took 930 MB on 32 cores with 1 thread set).

### Disk space of heavy work

Jobs that write large files to the local disk start only when what they are estimated to write fits in the space of the disk of the media location, with a part of it kept free for the database and the system: a twentieth of the disk, at least 2 GiB and at most 20 GiB. Video transcoding is estimated to write the original it downloads from a [storage backend](/administration/storage-backends) (none for an original on the local disk) and the encoded video, as large as the original scaled down to the target resolution. The estimate is rough, but a job is never started when it is sure not to fit.

A job that does not fit waits up to 30 seconds for others to end, then is put back in its queue for 10 minutes, without counting as a failure of its file; the queue is not paused, and the jobs after it that fit (smaller videos, thumbnails) run meanwhile, so that a large video does not hold back small files. A job that fails as the disk filled up nevertheless (ffmpeg writing more than estimated, or something else taking the space) is put back the same way. A video is encoded to a file of its own beside where it goes and moved there once done, so that a job that stops halfway does not leave a part of a video or remove the one encoded before. The admin gets a notification, at most once a day, when jobs wait for disk space.

## Split workers

If you prefer to throttle or distribute the workers, you can do this using the [environment variables](/install/environment-variables) to specify which container should pick up which tasks.

For example, for a simple setup with one container for the Web/API and one for all other microservices, you can do the following:

Copy the entire `immich-server` block as a new service and make the following changes to the **copy**:

```diff
- immich-server:
-   container_name: immich_server
...
-   ports:
-     - 2283:2283
+ immich-microservices:
+   container_name: immich_microservices
```

Once you have two copies of the immich-server service, make the following changes to each one. This will allow one container to only serve the web UI and API, and the other one to handle all other tasks.

```diff
services:
  immich-server:
    ...
+   environment:
+     IMMICH_WORKERS_INCLUDE: 'api'

  immich-microservices:
    ...
+   environment:
+     IMMICH_WORKERS_EXCLUDE: 'api'
```

## Jobs

When a new asset is uploaded it kicks off a series of jobs, which include metadata extraction, thumbnail generation, machine learning tasks, and storage template migration, if enabled. To view the status of a job navigate to the Administration -> Jobs page.

<img src={require('./img/admin-jobs.webp').default} width="60%" title="Admin jobs" />

Additionally, some jobs (such as memories generation) run on a schedule, which is every night at midnight by default. To change when they run or enable/disable a job navigate to System Settings -> [Nightly Tasks Settings](https://my.immich.app/admin/system-settings?isOpen=nightly-tasks).

<img src={require('./img/admin-nightly-tasks.webp').default} width="80%" title="Admin nightly tasks" />

:::note
Some jobs ([External Libraries](/features/libraries) scanning, Database Dump) are configured in their own sections in System Settings.
:::

## Library processing

_Library processing_ at the top of the Jobs page shows how far the photos and videos of all users are processed, step by step: metadata, thumbnails and previews, smart search, face detection, text recognition and duplicate detection. For each step, of the files it is for (not deleted; machine learning needs a preview, duplicate detection an embedding of smart search), how many it is done for, how many are left, how many it did per hour lately (since the start of the previous hour, from the job history), and about how long the rest takes at that pace. A step with files left and none done lately is stuck: the queues, the failed jobs and the job history tell why, for example a machine learning service that does not answer. Steps that are turned off in the settings say so. The files are counted at most every 30 seconds.

## Queues

Jobs wait in queues in Redis, but each queue keeps only 200 jobs waiting there. The rest of a large batch, such as a job for every file of the library after _All_ was pressed or the model of smart search changed, waits in the database, and comes into the queue as it runs low: Redis holds a window of each queue rather than the whole library in memory. The Jobs page counts the jobs waiting in the database as waiting too, and emptying a queue empties them as well. The jobs waiting in the database come out with the users taking turns (the user of their photo or video): one who uploads 50,000 photos at once does not hold back the photos of others behind them.

## Failed jobs

A job that fails is counted as failed on the Jobs page, and each queue keeps its last 1,000 failed jobs. Jobs are not tried again right away: the next job of the queue runs.

ffmpeg and the program that decodes photos are stopped when they make no progress (read, write or report nothing) for 10 minutes, for example on a file that sends a decoder into a loop or a storage that does not answer; the job fails. How long they take otherwise does not matter: a long video on a slow machine goes on as long as it progresses.

A job that fails because of where it runs rather than of its file, when the machine learning service does not answer, the disk is full, or a storage service does not answer or answers that it is busy or broken, is put back in its queue for later, 1 minute later, then 2, 4 and so on up to 30 minutes, and its queue waits that long too, as its other jobs would fail the same. After 8 times in a row (some 2 hours) it fails. Such failures do not count against the file below.

Jobs for a single file (metadata extraction, thumbnail generation, video transcoding, smart search, face detection and text recognition) are also tracked per file in the database, from before they start, so that a file that makes the server crash or run out of memory is noticed too. When such a job fails on a file 3 times in a row, or the server stops 3 times while working on it, the job is no longer queued for that file, not even by the nightly tasks or the buttons of the Jobs page. The Jobs page then lists these files with the user they belong to and why their job failed last, and _Retry_ queues the job again for them, for example after the server got more memory. A new version of the server tries them again by itself.

## Job history

_Job history_ on the Jobs page shows how many jobs ran, failed and were put back for later, today, over the last 3, 7, 30 or 365 days, or all: in all and over time on a chart, and per job with the share of them that failed. Below, why jobs failed, grouped by reason (the error without what differs from one file to another), with the kind of failure: the file's, a program stopped as stuck, killed as memory ran out, or the environment's (the machine learning service, the disk, a storage service). A reason, a job or a kind shows the failures of it, the last first, each with its error, its file and the user it belongs to.

When a job fails far more often than usual, at least 20 times in the last 24 hours, a fifth or more of the times it ran and three times its share in the 30 days before, the Jobs page and Job history say so, and the admin is notified, at most once a day for each job. Failures are kept for a year (at most the last 200,000), the counts of jobs for good.

## Job processing order

The below diagram shows the job run order for newly uploaded files

```mermaid
graph TD
    A[Asset Upload] --> B[Metadata Extraction]
    B --> C[Storage Template Migration]
    C --> D["Thumbnail Generation (Large, small, blurred and person)"]
    D --> E[Smart Search]
    D --> F[Face Detection]
    D --> G[OCR]
    D --> H[Video Transcoding]
    E --> I[Duplicate Detection]
    F --> J[Facial Recognition]
```
