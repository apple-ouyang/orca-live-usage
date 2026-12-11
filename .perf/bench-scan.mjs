#!/usr/bin/env node
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createFileScanCache, scanRecentTurns } from '../scanner.mjs'

const runs = Number(process.env.RUNS ?? 15)
const maxRecentTurns = Number(process.env.MAX_RECENT_TURNS ?? 50)
const maxFilesPerProvider = Number(process.env.MAX_FILES_PER_PROVIDER ?? 8)
const maxTailBytes = Number(process.env.MAX_TAIL_BYTES ? Number(process.env.MAX_TAIL_BYTES) : undefined)

function runOnce(cache) {
  const before = process.memoryUsage()
  const started = performance.now()
  const result = scanRecentTurns({
    home: process.env.HOME_DIR,
    maxRecentTurns,
    maxFilesPerProvider,
    ...(maxTailBytes ? { maxTailBytes } : {}),
    cache
  })
  const elapsed = performance.now() - started
  const after = process.memoryUsage()
  return {
    elapsedMs: elapsed,
    scanDurationMs: result.summary.scanDurationMs,
    turns: result.turns.length,
    providers: result.summary.activeProviders,
    totalCostUsd: result.summary.totalCostUsd,
    rssDeltaBytes: after.rss - before.rss,
    heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
    snapshot: result
  }
}

const coldCache = createFileScanCache()
const cold = runOnce(coldCache)
const warmCache = createFileScanCache()
// Warm without contaminating timing.
const warmup = runOnce(warmCache)
const warmRuns = []
const invalidatedRuns = []
const cache = warmCache
for (let i = 0; i < runs; i++) {
  warmRuns.push(runOnce(cache))
  const fresh = createFileScanCache()
  invalidatedRuns.push(runOnce(fresh))
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    n: values.length,
    min: sorted[0],
    median: sorted[Math.floor(sorted.length / 2)],
    max: sorted.at(-1)
  }
}

const result = {
  claim: 'scanRecentTurns cold and warm latency on current local agent logs',
  environment: {
    platform: process.platform,
    cpuModel: process.env.CPU_MODEL,
    node: process.version,
    runs,
    maxRecentTurns,
    maxFilesPerProvider,
    maxTailBytes: maxTailBytes ?? 262144,
    home: process.env.HOME_DIR,
    loadAvg: (await import('node:os')).loadavg(),
    cpus: (await import('node:os')).cpus().length
  },
  cold: { ...stats([cold.elapsedMs]), ...cold, snapshot: undefined },
  warm: { ...stats(warmRuns.map(r => r.elapsedMs)), rssDeltaBytes: stats(warmRuns.map(r => r.rssDeltaBytes)), heapUsedDeltaBytes: stats(warmRuns.map(r => r.heapUsedDeltaBytes)), runs: warmRuns.map(({ snapshot, ...r }) => r) },
  invalidated: { ...stats(invalidatedRuns.map(r => r.elapsedMs)), rssDeltaBytes: stats(invalidatedRuns.map(r => r.rssDeltaBytes)), heapUsedDeltaBytes: stats(invalidatedRuns.map(r => r.heapUsedDeltaBytes)), runs: invalidatedRuns.map(({ snapshot, ...r }) => r) },
  warmup: { ...warmup, snapshot: undefined },
  checksum: {
    turnIds: warmup.snapshot.turns.map(t => t.id),
    summaries: warmup.snapshot.summary
  }
}
console.log(JSON.stringify(result, null, 2))
