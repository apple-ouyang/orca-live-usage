# perf(scanner): read bounded DSH tail

## Why

`scanRecentTurns` decompressed every complete zstd frame in DSH logs before discarding everything except the final 256 KiB. CPU profiling showed that unbounded decompression was the dominant invalidated-cache cost. The branch also bounds DSH reads to 16 KiB after the first-pass optimization reached 42.3 ms.

## What changed

- Read only the trailing compressed bytes needed for the configured DSH tail.
- Decode frames from newest to oldest until enough output is available.
- Preserve the small head read that seeds Codex tail parsing.
- Add a multi-frame DSH zstd regression test.
- Cap DSH tail output at 16 KiB because the provider only needs its newest turn metadata.

## Scope

Only `scanner.mjs` DSH and Codex bounded reads, one behavior test, and `.perf` evidence scripts and artifacts. Parser semantics and output shape are unchanged. The complete turns and summary result is compared on a fixed copied input.

## Tradeoffs

The implemented DSH window is 16 KiB while other providers keep the 256 KiB default. A 64 KiB window for all providers reaches 10.6 ms on the fixed input but changes Codex timing, token, cost, and Pi turn-selection output. That experiment is rejected because it is a semantic change. Worker-pool scanning improves aggregate throughput but does not improve single-refresh latency, increases startup work, and consumes more memory.

## Blast Radius

Affects invalidated and cold scans of DSH zstd files and the Codex model seed read. Warm scans remain cache-driven and unchanged.

## Verification

Node v26.3.0. Original baseline: cold 166.2 ms, warm 3.21 ms, invalidated 429.7 ms. After this branch: cold 34.2 ms, warm 2.92 ms, invalidated 18.3 ms. Delta: cold 4.86x, invalidated 23.5x, warm 1.10x. Cold RSS delta fell from 156.4 MB to 27.0 MB. Invalidated RSS delta median fell from 4.8 MB to 2.6 MB, warm heap delta median fell from 1.8 MB to 1.5 MB, and invalidated heap delta median changed from a negative 1.6 MB to a negative 5.5 MB median because V8 released prior allocations during measurement.

On a fixed copied input, HEAD and this branch produce exactly equal complete output (`equal: true`). The invalidated scan went from 481.2 ms to 20.4 ms, a 23.6x speedup. CPU profiling after the change puts DSH zstd work at 2.0%, while bounded JSONL reads are 48.9% and directory traversal is 12.9%. The 100x target therefore requires reading materially less provider output, which changes the current business semantics.

Reproduction commands and full runs are in `.perf/bench-scan.mjs`, `.perf/fixed-input-ab.mjs`, `.perf/optimized-dsh16k.json`, `.perf/fixed-input-ab-16k.json`, and `.perf/cpu-prof/post-16k`. `node --test index.test.mjs` passes 19/19 tests.
