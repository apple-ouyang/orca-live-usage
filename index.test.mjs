import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'

import activate, { createLiveUsageController, deactivate } from './index.mjs'
import {
  computeDecodeTps,
  computeHitRate,
  computePrefillTokens,
  estimateCostUsd,
  formatCostUsd,
  formatLocalTime,
  formatStatusBarState,
  formatTimeAgo,
  unionMs
} from './metrics.mjs'
import {
  createFileScanCache,
  findRecentFiles,
  parseClaudeLines,
  parseCodexLines,
  parseDshLines,
  parseGrokSession,
  parsePiLines,
  readBoundedTailJsonl,
  readCodexInitialModel,
  scanRecentTurns
} from './scanner.mjs'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

function withTempHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'orca-live-usage-'))
  try {
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function writeJsonl(filePath, objects) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${objects.map((o) => JSON.stringify(o)).join('\n')}\n`, 'utf8')
}

test('orca-plugin.json matches Manifest v2 requirements', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.id, 'live-usage')
  assert.equal(manifest.engines.orca, '>=1.4.248')
  assert.equal(manifest.main, 'index.mjs')
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.icon)))
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.cover.path)))

  assert.equal(manifest.contributes.statusBarItems.length, 1)
  assert.equal(manifest.contributes.statusBarItems[0].id, 'live-usage-pill')
  assert.equal(manifest.contributes.statusBarItems[0].icon, 'activity')
  assert.equal(manifest.contributes.statusBarItems[0].command, 'refresh')
  assert.equal(manifest.contributes.statusBarItems[0].text, 'Live: --')

  assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])

  assert.equal(manifest.contributes.panels.length, 1)
  assert.equal(manifest.contributes.panels[0].id, 'live-usage-panel')
  assert.equal(manifest.contributes.panels[0].entry, 'panel/index.html')
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.contributes.panels[0].entry)))

  assert.deepEqual(manifest.contributes.commands.map((c) => c.id), ['refresh'])

  const settingsByKey = Object.fromEntries(manifest.contributes.settings.map((s) => [s.key, s]))
  assert.equal(settingsByKey.uiLanguage.default, 'auto')
  assert.deepEqual(settingsByKey.uiLanguage.enum, ['auto', 'en', 'zh-CN'])
  assert.equal(settingsByKey.pollIntervalSeconds.default, 10)
  assert.equal(settingsByKey.pollIntervalSeconds.minimum, 3)
  assert.equal(settingsByKey.pollIntervalSeconds.maximum, 120)
  assert.equal(settingsByKey.maxRecentTurns.default, 15)
  assert.equal(settingsByKey.maxRecentTurns.minimum, 5)
  assert.equal(settingsByKey.maxRecentTurns.maximum, 50)

  assert.deepEqual(
    manifest.capabilities.map((c) => c.kind).sort(),
    ['agent:read', 'settings:own', 'storage:own']
  )
  assert.equal(manifest.version, '1.1.0')
})

test('metrics math computes hit rate, decode tok/s, interval unions, and cost estimates', () => {
  assert.equal(computeHitRate(0, 0, 0), null)
  assert.ok(Math.abs(computeHitRate(100, 900, 0) - 90) < 1e-9)
  assert.ok(Math.abs(computeHitRate(50, 900, 50) - 90) < 1e-9)

  assert.equal(computeDecodeTps(100, 100), null) // below 250ms MIN_SAMPLE_MS
  assert.equal(computeDecodeTps(0, 1000), null)
  assert.equal(computeDecodeTps(250, 2000), 125)

  assert.equal(unionMs([[100, 300], [200, 500], [600, 700]]), 500)

  const est = estimateCostUsd('claude-sonnet-4-5', {
    inputTokens: 1000,
    cacheReadTokens: 100_000,
    cacheWriteTokens: 0,
    outputTokens: 2000
  })
  // (1000*3 + 100000*0.3 + 2000*15) / 1e6 = (3000 + 30000 + 30000) / 1e6 = 0.063
  assert.ok(est !== null && Math.abs(est - 0.063) < 1e-9)
  assert.equal(estimateCostUsd('unknown-local-model-xyz', { inputTokens: 100, outputTokens: 100 }), null)
  assert.equal(formatCostUsd(0.063, true), '~$0.063')
  assert.equal(formatCostUsd(1.25, false), '$1.25')
})

test('computePrefillTokens sums fresh + cached prompt tokens and reports unavailable instead of 0', () => {
  assert.equal(computePrefillTokens(100, 900), 1000)
  assert.equal(computePrefillTokens(2000, 0), 2000)
  assert.equal(computePrefillTokens(0, 1500), 1500)
  // No prompt tokens recorded at all -> unavailable (null), never a bogus 0.
  assert.equal(computePrefillTokens(0, 0), null)
  assert.equal(computePrefillTokens(null, undefined), null)
  assert.equal(computePrefillTokens(-5, '900'), null)
  assert.equal(computePrefillTokens(Number.NaN, Number.POSITIVE_INFINITY), null)
})

test('scanRecentTurns surfaces per-turn prefill tokens and a window total', () => {
  withTempHome((home) => {
    const base = 1_795_000_200_000
    writeJsonl(join(home, '.claude', 'projects', 'demo', 'c1.jsonl'), [
      { type: 'user', timestamp: new Date(base).toISOString(), message: { role: 'user', content: 'hi' } },
      {
        type: 'assistant',
        timestamp: new Date(base + 2000).toISOString(),
        message: {
          id: 'c-msg-1',
          model: 'claude-sonnet-4-5',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 900,
            cache_creation_input_tokens: 0,
            output_tokens: 200
          }
        }
      }
    ])
    const result = scanRecentTurns({ home, maxRecentTurns: 10, cache: createFileScanCache() })
    assert.equal(result.turns.length, 1)
    assert.equal(result.turns[0].prefillTokens, 1000) // 100 fresh + 900 cache read
    assert.equal(result.summary.totalPrefillTokens, 1000)
  })
})

test('parses Claude JSONL fixture with multi-block dedup, bookkeeping guard, and cost-state', () => {
  const t0 = Date.parse('2026-11-27T08:00:00.000Z')
  const lines = [
    { type: 'user', timestamp: new Date(t0).toISOString(), message: { role: 'user', content: 'hi' } },
    { type: 'attachment', timestamp: new Date(t0 + 1800).toISOString() },
    { type: 'user', isMeta: true, timestamp: new Date(t0 + 1900).toISOString(), message: { role: 'user', content: 'meta' } },
    {
      type: 'assistant',
      timestamp: new Date(t0 + 1500).toISOString(),
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 0,
          output_tokens: 150,
          output_tokens_details: { thinking_tokens: 40 }
        }
      }
    },
    {
      type: 'assistant',
      timestamp: new Date(t0 + 2500).toISOString(),
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 900,
          cache_creation_input_tokens: 0,
          output_tokens: 250,
          output_tokens_details: { thinking_tokens: 40 }
        }
      }
    },
    { type: 'cost-state', totalCostUSD: 0.042 }
  ]

  const turns = parseClaudeLines(lines, { sessionId: 'sess-claude', sourceFile: 'sess-claude.jsonl' })
  assert.equal(turns.length, 1)
  const turn = turns[0]
  assert.equal(turn.provider, 'claude')
  assert.equal(turn.model, 'claude-sonnet-4-5')
  assert.equal(turn.durationMs, 2500) // measured from user prompt t0, unaffected by attachment/isMeta
  assert.equal(turn.tokensPerSecond, 100) // 250 tok / 2.5s
  assert.equal(turn.hitPct, 90)
  assert.equal(turn.outputTokens, 250)
  assert.equal(turn.reasoningTokens, 40)
  assert.equal(turn.costUsd, 0.042)
  assert.equal(turn.costEstimated, false)
})

test('parses Codex JSONL fixture with OpenAI cache normalization and item windows', () => {
  const base = 1_795_000_000_000
  const lines = [
    { timestamp: base, payload: { type: 'session_meta', model: 'gpt-5-codex' } },
    { timestamp: base + 100, payload: { type: 'task_started', turn_id: 't1', started_at: base / 1000 } },
    {
      timestamp: base + 1500,
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        started_at_ms: base + 500,
        completed_at_ms: base + 1500,
        item: { type: 'Reasoning' }
      }
    },
    {
      timestamp: base + 2500,
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        started_at_ms: base + 1500,
        completed_at_ms: base + 2500,
        item: { type: 'CommandExecution' }
      }
    },
    {
      timestamp: base + 4000,
      payload: {
        type: 'item_completed',
        turn_id: 't1',
        started_at_ms: base + 3000,
        completed_at_ms: base + 4000,
        item: { type: 'AgentMessage' }
      }
    },
    {
      timestamp: base + 4100,
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 10_000,
            cached_input_tokens: 8_000,
            output_tokens: 400,
            reasoning_output_tokens: 150
          },
          total_token_usage: {
            input_tokens: 10_000,
            cached_input_tokens: 8_000,
            output_tokens: 400,
            reasoning_output_tokens: 150
          }
        }
      }
    },
    { timestamp: base + 4100, payload: { type: 'task_complete', turn_id: 't1', completed_at: (base + 4000) / 1000 } }
  ]

  const turns = parseCodexLines(lines, { sessionId: 'rollout-1', sourceFile: 'rollout-1.jsonl' })
  assert.equal(turns.length, 1)
  const turn = turns[0]
  assert.equal(turn.provider, 'codex')
  assert.equal(turn.model, 'gpt-5-codex')
  assert.equal(turn.inputTokens, 2000) // 10000 - 8000 cached
  assert.equal(turn.cacheReadTokens, 8000)
  assert.equal(turn.hitPct, 80)
  assert.equal(turn.decodeMs, 2000) // 1000ms Reasoning + 1000ms AgentMessage
  assert.equal(turn.ttftMs, 1000) // span 4000 - decode 2000 - tool 1000
  assert.equal(turn.tokensPerSecond, 200) // 400 / 2.0s
  assert.equal(turn.costEstimated, true)
  assert.ok(turn.costUsd > 0)
})

test('parses Grok, Pi, and DSH fixtures accurately', () => {
  // Grok
  const base = 1_795_000_010_000
  const grokEvents = [
    { type: 'turn_started', turn_number: 0, ts: base },
    { type: 'phase_changed', phase: 'waiting_for_model', ts: base + 10 },
    { type: 'phase_changed', phase: 'streaming_reasoning', ts: base + 600 },
    { type: 'phase_changed', phase: 'streaming_text', ts: base + 1600 },
    { type: 'turn_ended', turn_number: 0, ts: base + 2600 }
  ]
  const grokLedger = {
    session: { model: 'grok-code-fast', costUsdTicks: 250_000_000 },
    turns: [
      {
        turnNumber: 1,
        endedAt: base + 2650,
        inputTokens: 5000,
        cachedReadTokens: 4500,
        cacheCreationTokens: 0,
        outputTokens: 300,
        reasoningTokens: 100,
        costUsdTicks: 250_000_000
      }
    ]
  }
  const grokTurns = parseGrokSession(grokEvents, grokLedger, { sessionId: 'grok-s1' })
  assert.equal(grokTurns.length, 1)
  assert.equal(grokTurns[0].inputTokens, 500)
  assert.equal(grokTurns[0].hitPct, 90)
  assert.equal(grokTurns[0].decodeMs, 2000)
  assert.equal(grokTurns[0].ttftMs, 600)
  assert.equal(grokTurns[0].tokensPerSecond, 150)
  assert.equal(grokTurns[0].costUsd, 0.025)
  assert.equal(grokTurns[0].costEstimated, false)

  // Pi with statusline sample + aborted empty row skipped
  const piSamples = new Map([
    ['pi-s1', [{ t: base + 3000, ttftMs: 800, decodeMs: 2000, out: 320 }]]
  ])
  const piLines = [
    { type: 'session', id: 'pi-s1' },
    { type: 'model_change', modelId: 'claude-sonnet-4-5' },
    { timestamp: base, message: { role: 'user', content: 'run' } },
    {
      id: 'm1',
      timestamp: base + 3000,
      message: {
        role: 'assistant',
        usage: { input: 200, cacheRead: 1800, cacheWrite: 0, output: 320, reasoning: 0, cost: { total: 0.015 } }
      }
    },
    {
      id: 'm-abort',
      timestamp: base + 4000,
      message: {
        role: 'assistant',
        stopReason: 'aborted',
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
      }
    }
  ]
  const piTurns = parsePiLines(piLines, { sessionId: 'pi-s1', piSamplesBySession: piSamples })
  assert.equal(piTurns.length, 1)
  assert.equal(piTurns[0].ttftMs, 800)
  assert.equal(piTurns[0].decodeMs, 2000)
  assert.equal(piTurns[0].tokensPerSecond, 160)
  assert.equal(piTurns[0].hitPct, 90)
  assert.equal(piTurns[0].costUsd, 0.015)

  // DSH
  const dshLines = [
    { type: 'step/start', seq: 1, time: base, data: { turn: 1, step: 1, model: 'deepseek-reasoner' } },
    {
      type: 'assistant/message',
      seq: 2,
      time: base + 3000,
      data: {
        turn: 1,
        step: 1,
        model: 'deepseek-reasoner',
        stream: [
          { type: 'reasoning-chunks', time0: base + 500, dt: [500] },
          { type: 'text-chunks', time0: base + 1000, dt: [1500] }
        ],
        usage: { inputTokens: 300, cacheReadTokens: 2700, cacheWriteTokens: 0, outputTokens: 400, reasoningTokens: 120 }
      }
    }
  ]
  const dshTurns = parseDshLines(dshLines, { sessionId: 'dsh-s1' })
  assert.equal(dshTurns.length, 1)
  assert.equal(dshTurns[0].ttftMs, 500)
  assert.equal(dshTurns[0].decodeMs, 2000)
  assert.equal(dshTurns[0].tokensPerSecond, 200)
  assert.equal(dshTurns[0].hitPct, 90)
})

test('bounded tail reader drops partial leading line and scanRecentTurns reads multi-provider temp home', () => {
  withTempHome((home) => {
    const bigFile = join(home, 'big.jsonl')
    const padding = 'x'.repeat(200)
    const rows = []
    for (let i = 0; i < 60; i += 1) {
      rows.push(JSON.stringify({ idx: i, pad: padding }))
    }
    writeFileSync(bigFile, `${rows.join('\n')}\n`, 'utf8')

    const tail = readBoundedTailJsonl(bigFile, 1024)
    assert.equal(tail.truncated, true)
    assert.ok(tail.lines.length > 0 && tail.lines.length < 10)
    assert.equal(tail.lines[tail.lines.length - 1].idx, 59)

    // Bounded file count test
    const dir = join(home, 'many')
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 6; i += 1) {
      const f = join(dir, `f${i}.jsonl`)
      writeFileSync(f, '{"ok":true}\n', 'utf8')
      const ts = new Date(1_795_000_000_000 + i * 1000)
      utimesSync(f, ts, ts)
    }
    const newest = findRecentFiles(dir, { maxFiles: 3 })
    assert.equal(newest.length, 3)
    assert.ok(newest[0].path.endsWith('f5.jsonl'))
    assert.ok(newest[2].path.endsWith('f3.jsonl'))

    // Multi-provider scan including zstd DSH log
    const base = 1_795_000_100_000
    writeJsonl(join(home, '.claude', 'projects', 'demo', 'c1.jsonl'), [
      { type: 'user', timestamp: new Date(base).toISOString(), message: { role: 'user', content: 'hi' } },
      {
        type: 'assistant',
        timestamp: new Date(base + 2000).toISOString(),
        message: {
          id: 'c-msg-1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 200 }
        }
      }
    ])

    if (typeof zlib.zstdCompressSync === 'function') {
      const dshDir = join(home, '.dsh', 'sessions', 'proj', 'dsh-1')
      mkdirSync(dshDir, { recursive: true })
      const dshText = [
        JSON.stringify({ type: 'step/start', seq: 1, time: base + 3000, data: { turn: 1, step: 1, model: 'deepseek-chat' } }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: base + 5500,
          data: {
            turn: 1,
            step: 1,
            model: 'deepseek-chat',
            stream: [{ type: 'text-chunks', time0: base + 3500, dt: [2000] }],
            usage: { inputTokens: 50, cacheReadTokens: 950, cacheWriteTokens: 0, outputTokens: 300 }
          }
        })
      ].join('\n') + '\n'
      writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(dshText, 'utf8')))
    }

    const cache = createFileScanCache()
    const result = scanRecentTurns({ home, maxRecentTurns: 10, cache })
    assert.ok(result.turns.length >= 1)
    assert.ok(result.summary.activeProviders.includes('claude'))
    if (typeof zlib.zstdCompressSync === 'function') {
      assert.ok(result.summary.activeProviders.includes('dsh'))
      assert.equal(result.turns[0].provider, 'dsh') // newer timestamp comes first
      assert.equal(result.turns[0].tokensPerSecond, 150)
    }
  })
})

test('status bar formatter covers empty state, hit rate tones, and tooltip', () => {
  const empty = formatStatusBarState({ turns: [], summary: { latestTurn: null } })
  assert.equal(empty.text, 'Live: --')
  assert.equal(empty.tone, 'neutral')

  const healthy = formatStatusBarState({
    summary: {
      latestTurn: {
        provider: 'codex',
        model: 'gpt-5-codex',
        tokensPerSecond: 142.4,
        ttftMs: 1200,
        hitPct: 92.3,
        inputTokens: 1000,
        outputTokens: 600,
        cacheReadTokens: 12000,
        costUsd: 0.018,
        costEstimated: true
      }
    }
  })
  assert.equal(healthy.text, '142 t/s · 92% hit')
  assert.equal(healthy.tone, 'success')
  assert.match(healthy.tooltip, /codex · gpt-5-codex/)
  assert.match(healthy.tooltip, /TTFT 1\.2s/)
  assert.match(healthy.tooltip, /~\$0\.018/)

  const warn = formatStatusBarState({
    summary: {
      latestTurn: { provider: 'claude', tokensPerSecond: 62.5, hitPct: 68, inputTokens: 500, outputTokens: 100, cacheReadTokens: 1000 }
    }
  })
  assert.equal(warn.text, '62.5 t/s · 68% hit')
  assert.equal(warn.tone, 'warning')

  const danger = formatStatusBarState({
    summary: {
      latestTurn: { provider: 'claude', tokensPerSecond: 40, hitPct: 22, inputTokens: 800, outputTokens: 100, cacheReadTokens: 200 }
    }
  })
  assert.equal(danger.tone, 'danger')
})

test('controller refreshes on startup, command, panel request, and agent.status.changed done', async () => {
  const statusUpdates = []
  const panelPosts = []
  const eventHandlers = new Map()
  const commandHandlers = new Map()
  const panelHandlers = new Map()
  let scanCount = 0

  const mockOrca = {
    host: {
      has: () => true,
      async call(method, params) {
        if (method === 'settings.get') {
          return { settings: { pollIntervalSeconds: 15, maxRecentTurns: 10 } }
        }
        if (method === 'agents.list') {
          return { agents: [{ terminalId: 't1', agent: 'claude', state: 'done', title: 'Claude' }] }
        }
        if (method === 'statusBar.update') {
          statusUpdates.push(params)
          return { ok: true }
        }
        throw new Error(`unexpected host call: ${method}`)
      }
    },
    events: {
      on(name, fn) {
        eventHandlers.set(name, fn)
        return { dispose() { eventHandlers.delete(name) } }
      }
    },
    commands: {
      register(id, fn) {
        commandHandlers.set(id, fn)
        return { dispose() { commandHandlers.delete(id) } }
      }
    },
    panels: {
      handle(name, fn) {
        panelHandlers.set(name, fn)
        return { dispose() { panelHandlers.delete(name) } }
      },
      post(event, payload) {
        panelPosts.push({ event, payload })
      }
    },
    settings: {
      onDidChange() {
        return { dispose() {} }
      }
    },
    log() {}
  }

  let scheduledFn = null
  const controller = createLiveUsageController(mockOrca, {
    debounceMs: 25,
    setTimeout(fn) {
      scheduledFn = fn
      return 1
    },
    clearTimeout() {
      scheduledFn = null
    },
    setInterval() {
      return 2
    },
    clearInterval() {},
    scanRecentTurns() {
      scanCount += 1
      return {
        turns: [
          {
            id: `claude:s1:${scanCount}`,
            provider: 'claude',
            sessionId: 's1',
            model: 'claude-sonnet-4-5',
            tokensPerSecond: 120,
            ttftMs: null,
            decodeMs: null,
            durationMs: 2000,
            hitPct: 95,
            inputTokens: 100,
            outputTokens: 240,
            cacheReadTokens: 1900,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            costUsd: 0.012,
            costEstimated: false,
            endedAt: Date.now(),
            sourceFile: 's1.jsonl'
          }
        ],
        summary: {
          latestTurn: {
            provider: 'claude',
            model: 'claude-sonnet-4-5',
            tokensPerSecond: 120,
            hitPct: 95,
            inputTokens: 100,
            outputTokens: 240,
            cacheReadTokens: 1900,
            costUsd: 0.012,
            costEstimated: false
          },
          activeProviders: ['claude'],
          totalTurns: 1,
          avgTps: 120,
          avgHitPct: 95,
          totalCostUsd: 0.012,
          scannedAt: Date.now(),
          scanDurationMs: 1
        }
      }
    }
  })

  await controller.refresh('startup')
  assert.equal(scanCount, 1)
  assert.equal(statusUpdates.length, 1)
  assert.equal(statusUpdates[0].id, 'live-usage-pill')
  assert.equal(statusUpdates[0].text, '120 t/s · 95% hit')
  assert.equal(panelPosts.length, 1)
  assert.equal(panelPosts[0].event, 'usage.updated')

  // Working status does not schedule refresh
  controller.handleAgentStatusChanged({ state: 'working', paneKey: 'p1' })
  assert.equal(scheduledFn, null)

  // Done status schedules debounced refresh
  controller.handleAgentStatusChanged({ state: 'done', paneKey: 'p1', mainAgent: { state: 'done' } })
  assert.equal(typeof scheduledFn, 'function')
  await scheduledFn()
  assert.equal(scanCount, 2)
  assert.equal(statusUpdates.length, 2)

  // Panel get returns cached snapshot without extra scan; refresh forces scan
  const cached = await controller.getSnapshot()
  assert.equal(scanCount, 2)
  assert.equal(cached.activeAgents.length, 1)
  await controller.getSnapshot({ refresh: true })
  assert.equal(scanCount, 3)

  controller.dispose()

  // Smoke-test default activate/deactivate wiring
  await activate(mockOrca)
  assert.ok(eventHandlers.has('agent.status.changed'))
  assert.ok(commandHandlers.has('refresh'))
  assert.ok(panelHandlers.has('usage.get'))
  assert.ok(panelHandlers.has('usage.refresh'))
  const cmdResult = await commandHandlers.get('refresh')()
  assert.match(cmdResult, /^Live Usage: /)
  deactivate()
  assert.equal(eventHandlers.size, 0)
  assert.equal(commandHandlers.size, 0)
  assert.equal(panelHandlers.size, 0)
})

function makeHistoryMockOrca(storage) {
  return {
    host: {
      has: () => true,
      async call(method) {
        if (method === 'settings.get') {
          return { settings: {} }
        }
        if (method === 'agents.list') {
          return { agents: [] }
        }
        if (method === 'statusBar.update') {
          return { ok: true }
        }
        throw new Error(`unexpected host call: ${method}`)
      }
    },
    events: { on() { return { dispose() {} } } },
    commands: { register() { return { dispose() {} } } },
    panels: { handle() { return { dispose() {} } }, post() {} },
    settings: { onDidChange() { return { dispose() {} } } },
    storage,
    log() {}
  }
}

function makeHistoryStorage(initial = null) {
  const store = new Map(initial ? [['turnHistory.v1', initial]] : [])
  return {
    store,
    async get(key) {
      return store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : null
    },
    async set(key, value) {
      store.set(key, JSON.parse(JSON.stringify(value)))
    },
    async delete(key) {
      store.delete(key)
    }
  }
}

test('controller accumulates bounded turn history: dedup, 200-turn cap, 24h trim, and persistence', async () => {
  const nowMs = Date.now()
  const storage = makeHistoryStorage()

  function batchTurns(prefix, baseT, count) {
    const turns = []
    for (let i = 0; i < count; i += 1) {
      turns.push({
        id: `claude:s1:${prefix}-${i}`,
        provider: 'claude',
        sessionId: 's1',
        model: 'claude-sonnet-4-5',
        tokensPerSecond: 100,
        hitPct: 90,
        prefillTokens: 1000,
        endedAt: baseT - i * 1000
      })
    }
    return turns
  }

  let scanTurns = []
  const controller = createLiveUsageController(makeHistoryMockOrca(storage), {
    debounceMs: 1,
    setInterval() { return 1 },
    clearInterval() {},
    scanRecentTurns() {
      return {
        turns: scanTurns,
        summary: { latestTurn: scanTurns[0] ?? null, totalTurns: scanTurns.length, scannedAt: Date.now(), scanDurationMs: 1 }
      }
    }
  })

  // 120 fresh turns + 1 turn older than 24h must not enter history.
  scanTurns = [...batchTurns('b1', nowMs, 120), { id: 'claude:s1:ancient', provider: 'claude', endedAt: nowMs - 25 * 3600_000 }]
  await controller.refresh('startup')
  assert.equal(controller.getHistory().length, 120)

  // A second batch pushes past the 200-turn cap; oldest fresh turns are trimmed, stale one still excluded.
  scanTurns = batchTurns('b2', nowMs - 130_000, 120)
  await controller.refresh('poll')
  const history = controller.getHistory()
  assert.equal(history.length, 200)
  assert.ok(history.every((entry) => entry.t >= nowMs - 24 * 3600_000))
  assert.ok(history.every((entry) => entry.id !== 'claude:s1:ancient'))
  // Ascending time order for the graph.
  for (let i = 1; i < history.length; i += 1) {
    assert.ok(history[i].t >= history[i - 1].t)
  }

  // Re-scanning the same ids updates in place instead of duplicating.
  scanTurns = batchTurns('b1', nowMs, 120).map((turn) => ({ ...turn, tokensPerSecond: 111 }))
  await controller.refresh('poll')
  assert.equal(controller.getHistory().length, 200)
  const remerged = controller.getHistory().find((entry) => entry.id === 'claude:s1:b1-0')
  assert.equal(remerged.tps, 111)

  // Persisted through the plugin's own storage.
  const persisted = storage.store.get('turnHistory.v1')
  assert.ok(persisted)
  assert.equal(persisted.v, 1)
  assert.equal(persisted.turns.length, 200)

  // Snapshot exposes history for the panel graph.
  const snapshot = await controller.getSnapshot()
  assert.equal(snapshot.history.length, 200)
  controller.dispose()

  // A fresh worker (panel reload / host restart) reloads history from storage.
  const reloaded = createLiveUsageController(makeHistoryMockOrca(storage), {
    debounceMs: 1,
    setInterval() { return 1 },
    clearInterval() {},
    scanRecentTurns() {
      return { turns: [], summary: { latestTurn: null, totalTurns: 0, scannedAt: Date.now(), scanDurationMs: 1 } }
    }
  })
  const reloadedSnapshot = await reloaded.refresh('startup')
  assert.equal(reloadedSnapshot.history.length, 200)
  reloaded.dispose()
})

test('controller tolerates missing storage and corrupt stored history', async () => {
  // No storage at all: history stays in memory only.
  const noStorageOrca = makeHistoryMockOrca(undefined)
  const controller = createLiveUsageController(noStorageOrca, {
    debounceMs: 1,
    setInterval() { return 1 },
    clearInterval() {},
    scanRecentTurns() {
      return {
        turns: [{ id: 'pi:s1:m1', provider: 'pi', endedAt: Date.now(), tokensPerSecond: 50, hitPct: 80, prefillTokens: 500 }],
        summary: { latestTurn: null, totalTurns: 1, scannedAt: Date.now(), scanDurationMs: 1 }
      }
    }
  })
  const snapshot = await controller.refresh('startup')
  assert.equal(snapshot.history.length, 1)
  assert.equal(snapshot.history[0].id, 'pi:s1:m1')
  controller.dispose()

  // Corrupt stored payload falls back to empty history instead of throwing.
  const storage = makeHistoryStorage({ v: 1, turns: 'not-an-array' })
  const broken = createLiveUsageController(makeHistoryMockOrca(storage), {
    debounceMs: 1,
    setInterval() { return 1 },
    clearInterval() {},
    scanRecentTurns() {
      return { turns: [], summary: { latestTurn: null, totalTurns: 0, scannedAt: Date.now(), scanDurationMs: 1 } }
    }
  })
  const brokenSnapshot = await broken.refresh('startup')
  assert.equal(brokenSnapshot.history.length, 0)
  broken.dispose()
})

test('live-usage time formatters, tooltip local time, and panel script stay Orca-aligned', () => {
  const nowMs = Date.parse('2026-11-29T03:30:00.000Z')
  const tz = { timeZone: 'Asia/Shanghai' }
  assert.equal(formatTimeAgo(nowMs - 20_000, nowMs), 'just now')
  assert.equal(formatTimeAgo(nowMs - 7 * 60_000, nowMs), '7m ago')
  assert.equal(formatTimeAgo(nowMs - 3 * 3_600_000, nowMs), '3h ago')
  assert.equal(formatTimeAgo(nowMs - 2 * 86_400_000, nowMs), '2d ago')
  assert.equal(formatLocalTime(nowMs - 7 * 60_000, nowMs, tz), '11:23')
  assert.equal(formatLocalTime(Date.parse('2026-11-28T15:10:00.000Z'), nowMs, tz), 'Yesterday 23:10')
  assert.equal(formatLocalTime(Date.parse('2026-11-26T01:05:00.000Z'), nowMs, tz), '11/26 09:05')

  const pill = formatStatusBarState(
    {
      summary: {
        latestTurn: {
          provider: 'claude',
          model: 'claude-sonnet-4-5',
          tokensPerSecond: 120,
          hitPct: 95,
          inputTokens: 100,
          outputTokens: 240,
          cacheReadTokens: 1900,
          endedAt: nowMs - 7 * 60_000
        }
      }
    },
    nowMs,
    tz
  )
  assert.match(pill.tooltip, /Updated 7m ago · 11:23/)
  assert.doesNotMatch(pill.tooltip, /T\d{2}:\d{2}:\d{2}/)

  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match)
  assert.doesNotThrow(() => new Function(match[1]))
  assert.match(html, /fmtTimeAgo/)
  assert.match(html, /fmtLocalTime/)
})

test('Codex mid-turn tail hydration recovers real timing/speed and skips bogus 0ms durations', () => {
  const t0 = Date.parse('2026-12-01T04:40:00.000Z')
  // Tail starts mid-turn (no task_started), with item_completed carrying turn_id + timestamps
  const lines = [
    {
      timestamp: new Date(t0 + 4000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'turn-mid-1',
        started_at_ms: t0,
        completed_at_ms: t0 + 4000,
        item: { type: 'Reasoning' }
      }
    },
    {
      timestamp: new Date(t0 + 6000).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 'turn-mid-1',
        started_at_ms: t0 + 4000,
        completed_at_ms: t0 + 6000,
        item: { type: 'AgentMessage' }
      }
    },
    {
      timestamp: new Date(t0 + 6100).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { output_tokens: 15000, reasoning_output_tokens: 8000 },
          last_token_usage: {
            input_tokens: 10000,
            cached_input_tokens: 9500,
            output_tokens: 600,
            reasoning_output_tokens: 400
          }
        }
      }
    }
  ]

  const turns = parseCodexLines(lines, { initialModel: 'gpt-5.4' })
  assert.equal(turns.length, 1)
  assert.equal(turns[0].model, 'gpt-5.4')
  assert.equal(turns[0].outputTokens, 600)
  assert.equal(turns[0].reasoningTokens, 400)
  assert.equal(turns[0].decodeMs, 6000)
  assert.equal(turns[0].tokensPerSecond, 100)
  assert.equal(turns[0].durationMs, 6100)

  // Standalone token_count without task_started or item_completed must not report 0ms duration
  const bare = parseCodexLines([lines[2]], { initialModel: 'gpt-5.4' })
  assert.equal(bare.length, 1)
  assert.equal(bare[0].durationMs, null)

  // readCodexInitialModel scans past session_meta to turn_context
  withTempHome((home) => {
    const p = join(home, 'rollout.jsonl')
    writeJsonl(p, [
      { type: 'session_meta', payload: { id: 'abc' } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      { type: 'turn_context', payload: { model: 'gpt-5.4-codex' } }
    ])
    assert.equal(readCodexInitialModel(p), 'gpt-5.4-codex')
  })
})
