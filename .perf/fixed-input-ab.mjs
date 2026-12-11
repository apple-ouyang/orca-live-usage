#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const home = process.env.HOME_DIR
if (!home) throw new Error('Set HOME_DIR')
const tempDir = mkdtempSync(join(tmpdir(), 'orca-live-usage-baseline-'))
const snapshotHome = join(tempDir, 'home')
const logPaths = [
  ['.claude', 'projects'],
  ['.codex', 'sessions'],
  ['.codex', 'archived_sessions'],
  ['.pi', 'agent', 'sessions'],
  ['.dsh', 'sessions'],
  ['.grok', 'sessions'],
  ['.factory', 'sessions']
]
mkdirSync(snapshotHome, { recursive: true })
for (const parts of logPaths) {
  const source = join(home, ...parts)
  const target = join(snapshotHome, ...parts)
  try {
    cpSync(source, target, { recursive: true, preserveTimestamps: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error
    }
  }
}
const statuslineSamples = join(home, '.pi', 'agent', 'statusline-samples.jsonl')
try {
  mkdirSync(join(snapshotHome, '.pi', 'agent'), { recursive: true })
  cpSync(statuslineSamples, join(snapshotHome, '.pi', 'agent', 'statusline-samples.jsonl'), { preserveTimestamps: true })
} catch (error) {
  if (error?.code !== 'ENOENT') {
    throw error
  }
}
const options = { home: snapshotHome, maxRecentTurns: 50, maxFilesPerProvider: 8 }
const baselinePath = join(tempDir, 'scanner.mjs')
writeFileSync(baselinePath, execFileSync('git', ['show', 'HEAD:scanner.mjs'], { encoding: 'utf8' }))
writeFileSync(join(tempDir, 'metrics.mjs'), execFileSync('git', ['show', 'HEAD:metrics.mjs'], { encoding: 'utf8' }))
const baseline = await import(pathToFileURL(baselinePath))
const optimized = await import(pathToFileURL(fileURLToPath(new URL('../scanner.mjs', import.meta.url))))
const modules = { baseline: baseline.scanRecentTurns, optimized: optimized.scanRecentTurns }

function normalize(result) {
  return {
    activeProviders: result.summary.activeProviders,
    totalTurns: result.summary.totalTurns,
    totalCostUsd: result.summary.totalCostUsd,
    avgTps: result.summary.avgTps,
    avgHitPct: result.summary.avgHitPct,
    turns: result.turns.map((turn) => ({
      id: turn.id,
      provider: turn.provider,
      model: turn.model,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      durationMs: turn.durationMs,
      decodeMs: turn.decodeMs,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      reasoningTokens: turn.reasoningTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheWriteTokens: turn.cacheWriteTokens,
      costUsd: turn.costUsd
    }))
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const results = {}
for (const [name, scanRecentTurns] of Object.entries(modules)) {
  const warmCache = name === 'baseline' ? baseline.createFileScanCache() : optimized.createFileScanCache()
  for (let i = 0; i < 3; i += 1) {
    scanRecentTurns({ ...options, cache: warmCache })
  }
  const elapsedSamples = []
  const heapSamples = []
  for (let i = 0; i < 15; i += 1) {
    globalThis.gc()
    const before = process.memoryUsage().heapUsed
    const started = performance.now()
    const result = scanRecentTurns({ ...options, cache: createFreshCache(name) })
    elapsedSamples.push(performance.now() - started)
    heapSamples.push(process.memoryUsage().heapUsed - before)
    result.turns.length
  }
  const result = normalize(scanRecentTurns({ ...options, cache: createFreshCache(name) }))
  results[name] = {
    elapsedMs: median(elapsedSamples),
    heapUsedDeltaBytes: median(heapSamples),
    result
  }
}
function createFreshCache(name) {
  const cache = name === 'baseline' ? baseline.createFileScanCache() : optimized.createFileScanCache()
  return cache
}
const equal = JSON.stringify(results.baseline.result) === JSON.stringify(results.optimized.result)
console.log(JSON.stringify({
  equal,
  baselineElapsedMs: results.baseline.elapsedMs,
  optimizedElapsedMs: results.optimized.elapsedMs,
  baselineHeapUsedDeltaBytes: results.baseline.heapUsedDeltaBytes,
  optimizedHeapUsedDeltaBytes: results.optimized.heapUsedDeltaBytes,
  results
}, null, 2))
if (!equal) process.exitCode = 1
rmSync(tempDir, { recursive: true, force: true })
