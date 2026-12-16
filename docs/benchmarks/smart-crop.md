# Smart crop benchmark

The default detector chain stays **`smartcrop,attention`**. On this run attention's hit rate is 1.000 and smartcrop's is 0.979, a gap of 2.1 hit-rate points. That is under 5 points, so the chain does not change.

Guide: [docs/smart-crop.md](../smart-crop.md). Decision record: [ADR 0044](../../adr/0044-smart-crop.md).

## Run

```bash
pnpm bench:smart-crop
pnpm bench:smart-crop --dir packages/filevora/test/fixtures/smart-crop
pnpm bench:smart-crop --set 16:9
pnpm bench:smart-crop --detectors smartcrop,attention
```

`--dir` defaults to the committed fixtures. `--set` defaults to both `16:9` and `4:3`. `--detectors` defaults to `smartcrop`, `attention`, and `entropy`. Unknown names throw. The bench always uses `minTrim` 0.25 and does not grow the box for SD.

Measured on 2026-12-16 from `pnpm bench:smart-crop` with no extra flags. The set is `packages/filevora/test/fixtures/smart-crop/`: 24 generated PNGs (long side about 640) and `labels.json`. Subjects are labeled rectangles. The images are generated in this repository.

| | |
| --- | --- |
| CPU | Apple M5 Max (arm64), 18 cores |
| Memory | 64 GiB |
| OS | Darwin 27.2.0 |
| Node | 26.13.1 |

**CI runner: not measured.** The CI test checks that `metrics.json` and `index.html` exist. It does not assert a hit rate. No number on this page comes from a GitHub Actions runner.

Hit rate is the share of crops that keep at least 0.9 of the labeled subject. Retention is the intersection of the crop and the subject, divided by the subject area. Focus distance is the distance from the crop center to the subject center, as a fraction of the source diagonal. The `ms` column is detector time. It is not the Sharp analysis resize. `misses` counts a detector that returned nothing. A low retention is not a miss.

The script prints this table, then writes `metrics.json` and `index.html` under `os.tmpdir()/filevora-smart-crop-<pid>/`.

## Results

24 images, both ratio sets. Each detector's `all` row is 48 crops (24 images × 2 sets).

| Detector | Orientation | Ratio | n | Hit rate | Retention | Focus distance | ms | Misses |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| smartcrop | landscape | 16:9 | 11 | 1.000 | 1.000 | 0.159 | 7.3 | 0 |
| smartcrop | landscape | 4:3 | 11 | 0.909 | 0.987 | 0.130 | 7.8 | 0 |
| smartcrop | portrait | 9:16 | 8 | 1.000 | 1.000 | 0.099 | 9.1 | 0 |
| smartcrop | portrait | 3:4 | 8 | 1.000 | 0.989 | 0.098 | 8.6 | 0 |
| smartcrop | square | 1:1 | 10 | 1.000 | 1.000 | 0.060 | 5.3 | 0 |
| smartcrop | all | all | 48 | 0.979 | 0.995 | 0.112 | 7.5 | 0 |
| attention | landscape | 16:9 | 11 | 1.000 | 0.991 | 0.132 | 4.6 | 0 |
| attention | landscape | 4:3 | 11 | 1.000 | 1.000 | 0.114 | 4.9 | 0 |
| attention | portrait | 9:16 | 8 | 1.000 | 1.000 | 0.069 | 5.1 | 0 |
| attention | portrait | 3:4 | 8 | 1.000 | 1.000 | 0.069 | 5.6 | 0 |
| attention | square | 1:1 | 10 | 1.000 | 1.000 | 0.037 | 3.3 | 0 |
| attention | all | all | 48 | 1.000 | 0.998 | 0.087 | 4.6 | 0 |
| entropy | landscape | 16:9 | 11 | 1.000 | 1.000 | 0.132 | 6.7 | 0 |
| entropy | landscape | 4:3 | 11 | 1.000 | 1.000 | 0.121 | 6.9 | 0 |
| entropy | portrait | 9:16 | 8 | 1.000 | 1.000 | 0.097 | 9.9 | 0 |
| entropy | portrait | 3:4 | 8 | 1.000 | 0.995 | 0.097 | 8.2 | 0 |
| entropy | square | 1:1 | 10 | 1.000 | 1.000 | 0.061 | 8.6 | 0 |
| entropy | all | all | 48 | 1.000 | 0.999 | 0.103 | 7.9 | 0 |

The only crop under the 0.9 line was smartcrop on `group-wide.png` in the `4:3` set (ratio `4:3`, retention 0.859). That is why the landscape `4:3` hit rate is 0.909 (10 of 11) and the smartcrop total is 0.979 (47 of 48).

Small-subject samples (8 per detector: four images × both sets) were hits for smartcrop, attention, and entropy, with retention 1.000. `portrait-on-wide.png` was a hit for every detector on both sets.

## Chain, bias, and minTrim

The default chain stays `smartcrop,attention`. Entropy is a benchmark baseline and is not in the chain.

Point detectors stay centered. `smartCropBox` in `packages/filevora/src/smart-crop/box.ts` centers the box on the focus point. It has no thirds argument. A thirds shift would change that placement. Attention and entropy are already at hit rate 1.000, so a thirds bias cannot gain more than 2 hit-rate points, and it was not added. Centering stays (`bias: none`).

`minTrim` stays **0.25**. Small-subject and `portrait-on-wide.png` were already hits, so a lower trim was not adopted. Detector confidence is still returned. No low-score shrink was added.

## Analysis time and storage

The bench `ms` column is detector time. Analysis time was measured on the same 24 images afterward: `analyzeImage` at long side 512, one untimed warmup, then one timed pass. The mean was **3.96 ms** (range 3.22–5.01). `portrait-center.png` took 3.75 ms in that pass.

Byte sizes are not in the bench output. They were measured for `portrait-center.png` (360×640) with `encodeMediaLibraryImage`, the media-library encoder, on the `16:9` set. smartcrop chose ratio `9:16` and the box was 312×554 (`minTrim` 0.25, no SD grow). HD is PNG at compression 9. SD is WebP at quality 90. The source long side is 640, so HD (max long side 5000) and SD (max long side 640) do not resize the full frame.

| Version | Pixels | Bytes |
| --- | --- | ---: |
| HD | 360×640 | 2353 |
| SD | 360×640 | 3192 |
| HD-smart | 312×554 | 2030 |
| SD-smart | 312×554 | 3068 |

HD+SD is 5545 bytes. The two extra versions are 5098 bytes together. This fixture is a generated graphic, so the absolute sizes are small. Do not use them as a camera-photo estimate. The same note is in [docs/smart-crop.md](../smart-crop.md#storage).
