# HLS encode benchmark (experimental)

HLS output is **experimental** in 1.4.0 ([ADR 0036](../../adr/0036-hls-output.md), [ADR 0030](../../adr/0030-experimental-features.md)). This page records how long the HLS encode takes and how much it writes, so you can size workers, `FILEVORA_JOB_TIMEOUT_SECONDS`, and storage. Guide: [docs/hls.md](../hls.md). Script: [`scripts/bench-hls.ts`](../../scripts/bench-hls.ts).

## Procedure

```bash
pnpm build
node --experimental-strip-types scripts/bench-hls.ts --minutes 10
node --experimental-strip-types scripts/bench-hls.ts --minutes 10 --threads 2
```

Options: `--minutes <n>` (default 10), `--renditions 360,480,720,1080` (default ladder), `--threads <n>`, `--keep` (keep the temp dir).

The script:

1. Generates a 1920x1080, 30 fps sample with FFmpeg in a temp dir (`testsrc2` video plus a 440 Hz `sine` tone, `libx264 -preset ultrafast`, AAC). No media is committed. Generation is not timed.
2. Probes it with `ffprobe` and builds the FFmpeg arguments with `buildHlsArgs` from the built package, the same argument list `encodeHls` runs in the worker: default ladder `360,480,720,1080`, default bitrates, 6 s fMP4 segments, shared AAC audio, `libx264 -preset veryfast`.
3. Runs FFmpeg once under `/usr/bin/time` (CPU time and peak RSS) and measures wall time, bytes, and object count per rendition.
4. Prints the tables below and extrapolates linearly to 1 h and 2 h. Media segments scale with duration; playlists and init segments do not.

It is encode-only: no S3, no database, no network. In the worker, upload runs while FFmpeg encodes (segments are uploaded and deleted as they complete), so the extra time is mostly the tail of the last uploads; it depends on your storage and is not measured here. Without uploads, local disk peaks at the full package size; in the worker it stays smaller as long as uploads keep up (see [docs/hls.md](../hls.md#long-videos)).

`--threads N` adds `-threads N` as an output option. FFmpeg applies it to each of the four `libx264` encoders, and decoding and scaling run on their own threads, so it does **not** emulate a two-core machine (the run below still kept about 6 cores busy). Use the CPU time to reason about smaller workers.

## Machine

Maintainer's reference machine, measured on 2026-12-14:

| | |
| --- | --- |
| CPU | Apple M5 Max (arm64), 18 cores (6 performance + 12 efficiency) |
| Memory | 64 GiB |
| OS | macOS 27.2.1 (Darwin 27.2.0) |
| FFmpeg | 9.1 (Homebrew) |
| Node | 26.13.1 |

**CI runner: not measured.** The benchmark is not part of `pnpm test` or CI, and no number on this page comes from a GitHub Actions runner. Add a row when one is measured.

## Results: 10-minute 1080p30 sample (measured)

Source: 10 min, 1080p30 `testsrc2` + sine, 1114.9 MiB (the `ultrafast` source is large; its size does not affect the output).

| Rendition | Size (MiB) | Objects |
| --- | ---: | ---: |
| 360p | 57.4 | 102 |
| 480p | 100.2 | 102 |
| 720p | 199.5 | 102 |
| 1080p | 353.9 | 102 |
| audio | 9.3 | 103 |
| **Total** (incl. master playlist) | **720.4** | **512** |

Each video rendition is 1 playlist + 1 init segment + 100 segments of 6 s; audio is 1 playlist + 1 init + 101 segments.

| Run | Wall time | Speed (media s / wall s) | CPU time (user+sys) | Avg. cores busy | FFmpeg peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| FFmpeg default threads (all cores) | 70.0 s | 8.57x | 819.5 s | 11.7 | 1476 MiB |
| `--threads 2` (per encoder) | 106.9 s | 5.61x | 666.9 s | 6.2 | 672 MiB |

The `--threads 2` run wrote 725.4 MiB (rate control differs slightly with fewer threads).

## Extrapolation to 1 h and 2 h (linear, not measured)

| Duration | Wall time, all cores | Wall time, `--threads 2` | Output | Objects |
| --- | ---: | ---: | ---: | ---: |
| 10 min (measured) | 1 min 10 s | 1 min 47 s | 720 MiB | 512 |
| 1 h | ≈ 7 min | ≈ 10 min 42 s | ≈ 4.2 GiB | ≈ 3,017 |
| 2 h | ≈ 14 min | ≈ 21 min 23 s | ≈ 8.4 GiB | ≈ 6,023 |

Output size follows the bitrate table more than the content: the 1080p rendition averaged 4.95 Mbit/s against a 5 Mbit/s target. Real footage with the default ladder should therefore land near the same figures (about 4.2 GiB per hour of a 1080p or larger source; static or simple footage can come in below target). That is an expectation from rate control, not a measurement on real footage. The object count depends only on duration and segment length. Storage is reported in `storage.versionBytes`, not in the quota.

## Reading the numbers for your workers

- **CPU per media second.** The encode used 1.1–1.4 CPU-seconds per second of video on this machine. On a worker with two cores of similar per-core speed that is roughly 0.6–0.7 s of wall time per second of video, if the encode were the only job (derived from the CPU time, not measured).
- **Real footage is slower.** `testsrc2` is synthetic and easy to encode; camera footage with motion, grain, or noise can take 1.5–3x longer. Cloud x86 vCPUs are usually slower per core than this machine, and `FILEVORA_WORKER_CONCURRENCY` (default 2) runs encodes side by side.
- **Doctor estimate.** `filevora doctor` (`hls-limits`) assumes about one second of encoding per second of 1080p-equivalent video, i.e. 1.75x the duration for the default ladder. That is about 15x the wall time measured here with all cores and 2.5–3x the two-core figure derived above: deliberately conservative for small or shared workers and difficult footage. Keep it as the planning figure unless you measure your own hardware.
- **Memory.** FFmpeg peaked at about 1.5 GiB with all cores (fewer threads use less). Size worker memory for `FILEVORA_WORKER_CONCURRENCY` parallel encodes.

### Suggested limit pairs (default ladder)

From the doctor estimate (`ceil(duration × 1.753)`), rounded up:

| `FILEVORA_VIDEO_MAX_DURATION_SECONDS` | Doctor estimate | `FILEVORA_JOB_TIMEOUT_SECONDS` |
| ---: | ---: | ---: |
| 600 (default) | 1052 s | 3600 (default) |
| 1800 | 3156 s | 3600 |
| 3600 | 6312 s | 7200 |
| 7200 | 12623 s | 14400 |

No video longer than 10 minutes was encoded for this page. On a machine like the one above, linear extrapolation puts a 2-hour encode at about 14–22 minutes; the larger timeouts cover slower workers and harder content. Raise both variables together; `filevora doctor` warns `DOCTOR_HLS_LIMITS` when the timeout is below its estimate.

## Caveats

- One sample, one machine, one 10-minute run per configuration. No variance is reported. A later 1-minute check run on the same machine (all cores) gave 8.65x realtime and 71.0 MiB, consistent with the 10-minute figures.
- Synthetic content (`testsrc2`, constant sine tone). Wall and CPU time on real footage will be higher; output size will be close because rate control targets the configured bitrates.
- Linear extrapolation assumes constant speed; very long encodes on a shared or thermally limited machine can be slower.
- Upload time, S3 request cost, and the time to download the original into the worker are not included.
