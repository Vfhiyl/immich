# Native Libraries

The server reads and writes images with libvips, through sharp. It does not use a libvips installed on the machine or one that comes with sharp's prebuilt packages: libvips and every library it uses are built from source with changes of our own, mostly to use less memory, and shipped as two files that depend on nothing but glibc (Linux x64 only):

- sharp's native module, with libvips inside;
- `immich-thumbnail`, a program that makes the image the preview, the thumbnail and the thumbhash of a photo are made from. It reads the photo once, from top to bottom, keeping only the lines it still needs, and runs in a process of its own, which gives all of its memory back when it is done. It writes that image to a file in the system's temporary directory (`TMPDIR`, by default `/tmp`), removed once the files are made: a large one (the preview of a long screenshot, up to 16 MP, 48 MB; the full-size image of an edited photo, 600 MB for 200 MP) stays there while the server reads it, mapped into memory rather than copied into it. If `/tmp` is a `tmpfs`, those files are in memory after all; point `TMPDIR` to a disk then.

A 48 MP photo takes about 80 MB to make its preview from, instead of about 250 to 500 MB; a 200 MP HEIC photo of a phone about 110 MB instead of about 900 MB. HEIC photos of phones are decoded a row of tiles at a time; camera RAW files are read at half their size when their preview is smaller than that (a 24 MP RAW file about 130 MB instead of about 380 MB). The image a person's face is cut from is made the same way, only as large as the face needs, instead of the whole photo (for a 200 MP photo about 110 MB instead of about 680 MB); so is the full-size image of an edited photo, through a file (for a 200 MP photo the server takes about 200 MB instead of about 800 MB).

The sources, the patches (each says what it changes and why) and how to build them are in [`native/`](https://github.com/Vfhiyl/immich/tree/feat/object-storage/native) of the repository.

## Installing

The Docker image installs them. Without Docker, download the archive of the release named in `native/release.txt` of the repository, check its SHA-256, and install it after `pnpm install`:

```bash
server/bin/install-native immich-native-<release>-linux-x64.tar.gz
```

or build it from source with `native/build.sh` (see `native/LIBRARIES.md`). The server does not start without them.

## ffmpeg

Videos are read, transcoded and given their previews by ffmpeg. Immich's images have **jellyfin-ffmpeg** (FFmpeg with Jellyfin's changes): among them `tonemapx`, which the server uses to turn HDR video (as phones film it, HLG or Dolby Vision, and HDR10) into the colours of an ordinary screen. Without Docker, install the same version, as the static build Jellyfin publishes with it (it depends on nothing but glibc 2.28, Linux x64 only), after `pnpm install`:

```bash
server/bin/install-ffmpeg            # downloads it from Jellyfin's release
server/bin/install-ffmpeg ARCHIVE    # or jellyfin-ffmpeg_<version>_portable_linux64-gpl.tar.xz, downloaded before
```

It checks the SHA-256 of the archive and puts `ffmpeg` and `ffprobe` in `server/native/ffmpeg`, which the server then runs rather than those on `PATH`: the same program as in the images, for the same previews and videos. The version is the one of Immich's images (`immich-app/base-images`), updated with them.

Without it, the server runs the ffmpeg on `PATH` (the system's, for instance), and says so when it starts if that is not jellyfin-ffmpeg: without `tonemapx` it tone maps HDR video with FFmpeg's own filters `zscale` and `tonemap`, more slowly, its colours set to come close to those of `tonemapx`; an ffmpeg with neither makes the previews and videos of HDR video with washed out colours. Hardware acceleration uses filters and devices of jellyfin-ffmpeg too; the drivers of the devices (such as Intel's media driver or NVIDIA's) are the machine's either way.

## Patents and licences

The libraries include a decoder of HEVC (FFmpeg's, only that part of FFmpeg), which HEIC photos need; jellyfin-ffmpeg includes encoders and decoders of HEVC, H.264 and AAC among others (its licence is the GPL, version 3). HEVC is covered by patents in some countries. **Whoever deploys the server is responsible for what their use of it requires**; this project provides the program and its code. The libraries keep their licences (several are LGPL); the archive lists their sources and includes our patches, so that they can be built again.

## Previews of very long images

Previews and thumbnails have the size set in the settings as their short side, as in Immich, for images up to about 7.7:1 (almost all photos). Longer images, such as long screenshots and panoramas, get previews of at most 16 megapixels (for the default preview size of 1440, in proportion for other sizes), so that a long screenshot can still be read in its preview: one of 1080 × 10000 keeps its size, one of 1080 × 20000 gets a preview of 885 × 16383. Thumbnails keep a long side of at most 4096. No side is larger than 16383 pixels, which WebP cannot exceed. The previews and thumbnails of long images made before are made again once, in the background.
