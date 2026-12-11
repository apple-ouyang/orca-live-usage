# perf(scanner): read bounded DSH tail

## Why

`scanRecentTurns` decompressed every complete zstd frame in DSH logs before discarding everything except the final 256 KiB. CPU profiling showed that unbounded decompression was the dominant invalidated-cache cost.

## What changed

- Read only the trailing compressed bytes needed for the configured DSH tail.
- Decode frames from newest to oldest until enough output is available.
- Preserve the small head read that seeds Codex tail parsing.
- Add a multi-frame DSH zstd regression test.

## Scope

Only `scanner.mjs` DSH and Codex bounded reads, one behavior test, and `.perf` evidence scripts and artifacts. Parser semantics and output shape are unchanged.

## Tradeoffs

A 64 KiB DSH tail was rejected because it changed Codex metrics. The implemented 256 KiB window matches the existing `DEFAULT_MAX_TAIL_BYTES`. CPU-heavy zstd work remains synchronous; concurrent worker scanning was tested separately but added process overhead without improving wall time.

## Blast Radius

Affects invalidated and cold scans of DSH zstd files and the Codex model seed read. Warm scans remain cache-driven and unchanged.

## Verification

Node v26.3.0. Baseline: cold 166.2 ms, warm 3.21 ms, invalidated 429.7 ms. After: cold 41.5 ms, warm 3.45 ms, invalidated 42.3 ms. Delta: cold 4.00x, invalidated 10.16x; warm is effectively unchanged at 0.92x. Cold RSS delta fell from 149.1 MB to 35.7 MB, and warm heap delta median changed from 1.70 MB to 1.64 MB.

On a fixed copied input, baseline and optimized outputs were equal (`equal: true`), and the invalidated scan went from 481.2 ms to 97.3 ms, a 4.95x speedup. Bottleneck evidence is in `.perf/cpu-prof`. Reproduction commands and full runs are in `.perf/bench-scan.mjs`, `.perf/fixed-input-ab.mjs`, and the corresponding JSON artifacts. `node --test index.test.mjs` passes 19/19 tests.
