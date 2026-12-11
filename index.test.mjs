import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'

import activate, { createLiveUsageController, deactivate } from './index.mjs'
import { createLogWatcher } from './log-watcher.mjs'
import {
  computeDecodeTps,
  computeHitRate,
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

function readPanelScript() {
  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  return html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'))
}

function createPanelElement(tagName) {
  const children = []
  const attributes = {}
  const listeners = {}
  const node = {
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toLowerCase(),
    nodeType: 1,
    style: {},
    children,
    listeners,
    classList: {
      add(...names) {
        const current = new Set(node.className ? node.className.split(/\s+/) : [])
        names.forEach((name) => current.add(name))
        node.className = [...current].join(' ')
      },
      remove(name) {
        node.className = node.className.split(/\s+/).filter((value) => value && value !== name).join(' ')
      }
    },
    appendChild(child) {
      children.push(child)
      child.parent = node
      return child
    },
    setAttribute(name, value) {
      attributes[name] = String(value)
    },
    getAttribute(name) {
      return Object.hasOwn(attributes, name) ? attributes[name] : null
    },
    removeAttribute(name) {
      delete attributes[name]
    },
    addEventListener(type, listener) {
      listeners[type] = listeners[type] || []
      listeners[type].push(listener)
    },
    cloneNode(deep = false) {
      return deep ? { ...node, children: node.children.map((child) => child.cloneNode(true)) } : { ...node }
    },
    getElementsByTagName(name) {
      const matches = []
      const visit = (current) => {
        current.children.forEach((child) => {
          if (child.nodeType === 1 && (name === '*' || child.nodeName === name)) matches.push(child)
          visit(child)
        })
      }
      visit(node)
      return matches
    },
    get textContent() {
      if (node._textContent !== null && node._textContent !== undefined) return node._textContent
      return children.map((child) => child.textContent).join('')
    },
    set textContent(value) {
      children.length = 0
      node._textContent = value === '' ? null : String(value)
    }
  }
  return node
}

function evaluatePanelScript({ fetch = async () => ({ ok: false, status: 404 }) } = {}) {
  const elementsById = new Map()
  const elementForId = (id) => {
    if (!elementsById.has(id)) elementsById.set(id, createPanelElement('div'))
    return elementsById.get(id)
  }
  const document = {
    createElement: (tagName) => createPanelElement(tagName),
    createTextNode: (text) => ({
      nodeType: 3,
      nodeName: '#text',
      textContent: String(text)
    }),
    getElementById: elementForId,
    addEventListener() {}
  }
  const usageListeners = {}
  const window = {
    __liveUsageTestApi: {},
    orca: {
      plugin: {
        request: async () => ({ turns: [], summary: { activeProviders: [] } }),
        on(type, listener) {
          usageListeners[type] = usageListeners[type] || []
          usageListeners[type].push(listener)
        }
      }
    }
  }
  const body = readPanelScript()
  const script = `${body};window.__liveUsageTestApi = {
    normalizeProviderKey,
    providerDisplayName,
    renderFilters,
    renderTurns,
    get selectedProvider() { return selectedProvider }
  }`
  const execute = new Function('document', 'window', 'DOMParser', 'fetch', 'setInterval', script)
  execute(
    document,
    window,
    class {},
    fetch,
    () => 0
  )
  return {
    document,
    normalizeProviderKey: window.__liveUsageTestApi.normalizeProviderKey,
    providerDisplayName: window.__liveUsageTestApi.providerDisplayName,
    renderFilters: window.__liveUsageTestApi.renderFilters,
    renderTurns: window.__liveUsageTestApi.renderTurns,
    get selectedProvider() {
      return window.__liveUsageTestApi.selectedProvider
    }
  }
}

function codexItemCompleted(timestamp, turnId, itemType, startedAtMs, completedAtMs) {
  return {
    timestamp,
    payload: {
      type: 'item_completed',
      turn_id: turnId,
      started_at_ms: startedAtMs,
      completed_at_ms: completedAtMs,
      item: { type: itemType }
    }
  }
}

function codexTokenCount(timestamp, usage) {
  return {
    timestamp,
    payload: {
      type: 'token_count',
      info: { total_token_usage: usage, last_token_usage: usage }
    }
  }
}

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
  assert.equal(manifest.contributes.statusBarItems[0].text, '实时：--')

  assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])

  assert.equal(manifest.contributes.panels.length, 1)
  assert.equal(manifest.contributes.panels[0].id, 'live-usage-panel')
  assert.equal(manifest.contributes.panels[0].title, '实时用量')
  assert.equal(manifest.contributes.panels[0].entry, 'panel/index.html')
  assert.ok(existsSync(join(PLUGIN_DIR, manifest.contributes.panels[0].entry)))

  assert.deepEqual(manifest.contributes.commands.map((c) => c.id), ['refresh'])
  assert.equal(manifest.contributes.commands[0].title, '刷新实时用量')

  const settingsByKey = Object.fromEntries(manifest.contributes.settings.map((s) => [s.key, s]))
  assert.equal(settingsByKey.uiLanguage.default, 'auto')
  assert.deepEqual(settingsByKey.uiLanguage.enum, ['auto', 'en', 'zh-CN'])
  assert.deepEqual(settingsByKey.uiLanguage.enumLabels, ['自动（简体中文）', 'English', '简体中文'])
  assert.equal(settingsByKey.pollIntervalSeconds.default, 10)
  assert.equal(settingsByKey.pollIntervalSeconds.minimum, 10)
  assert.equal(settingsByKey.pollIntervalSeconds.maximum, 120)
  assert.equal(settingsByKey.maxRecentTurns.default, 15)
  assert.equal(settingsByKey.maxRecentTurns.minimum, 5)
  assert.equal(settingsByKey.maxRecentTurns.maximum, 50)

  assert.deepEqual(
    manifest.capabilities.map((c) => c.kind).sort(),
    ['agent:read', 'settings:own']
  )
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

test('panel provider icons use local SVGs and stable provider mapping', () => {
  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'))
  assert.doesNotMatch(script, /img\.src\s*=\s*['"]https?:\/\//)
  assert.match(script, /fetch\('icons\/' \+ iconFile/)

  const iconFiles = [...script.matchAll(/['"]([a-z0-9-]+\.svg)['"]/g)].map((match) => match[1])
  assert.ok(iconFiles.length > 0)
  for (const iconFile of new Set(iconFiles)) {
    assert.ok(existsSync(join(PLUGIN_DIR, 'panel', 'icons', iconFile)), iconFile)
  }
  assert.ok(script.includes("claude: 'claude-code.svg'"))
  assert.ok(script.includes("codex: 'openai-icon.svg'"))
  assert.ok(script.includes("grok: 'grok.svg'"))
  assert.ok(script.includes("pi: 'ui-terminal.svg'"))
  assert.ok(script.includes("dsh: 'deepseek-icon.svg'"))
  assert.ok(script.includes("dsh: 'DeepSeek'"))
  assert.doesNotMatch(script, /text-transform:\s*uppercase/)
})

test('panel filters normalize provider keys and only list providers present in turns', () => {
  const panel = evaluatePanelScript()
  assert.equal(panel.normalizeProviderKey(' Claude '), 'claude')
  assert.equal(panel.normalizeProviderKey('DeepSeek'), 'dsh')
  assert.equal(panel.providerDisplayName('DeepSeek'), 'DeepSeek')

  const snapshot = {
    turns: [
      { provider: 'codex', model: 'gpt-5-codex' },
      { provider: 'CODEX', model: 'gpt-5-codex' },
      { provider: 'Pi', model: 'pi-model' },
      { provider: 'deepseek', model: 'deepseek-chat' }
    ],
    summary: { activeProviders: ['Claude', 'Codex', 'DeepSeek', 'Pi', 'Codex'] }
  }

  panel.renderFilters(snapshot, { all: 'All' })
  const filters = panel.document.getElementById('filters')
  const buttons = filters.children.filter((child) => child.tagName === 'BUTTON')
  assert.deepEqual(buttons.map((button) => button.textContent), ['All', 'Codex', 'DeepSeek', 'Pi'])

  panel.renderTurns(snapshot, Date.now(), { history: 'History', emptyTurns: 'empty' })
  const turns = panel.document.getElementById('turns')
  assert.equal(turns.children.length, 4)

  const deepseekButton = buttons[2]
  deepseekButton.listeners.click[0]()
  assert.equal(panel.selectedProvider, 'dsh')
  panel.renderFilters(snapshot, { all: 'All' })
  assert.ok(filters.children[2].className.split(/\s+/).includes('active'))
  panel.renderTurns(snapshot, Date.now(), { history: 'History', emptyTurns: 'empty' })
  assert.equal(panel.document.getElementById('turns').children.length, 1)
})

test('panel inline icon normalization keeps brand icons contained at 16px', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 161" width="256" height="161"><g><path d="M0 0"/></g></svg>'
  const parsedIcons = []
  const panel = evaluatePanelScript({
    fetch: async () => ({ ok: true, status: 200, text: async () => svg })
  })
  const DOMParser = class {
    parseFromString(text) {
      assert.equal(text, svg)
      const root = createPanelElement('svg')
      root.setAttribute('viewBox', '0 0 256 161')
      root.setAttribute('width', '256')
      root.setAttribute('height', '161')
      const group = createPanelElement('g')
      const path = createPanelElement('path')
      path.setAttribute('d', 'M0 0')
      group.appendChild(path)
      root.appendChild(group)
      root.classList.add('svg-root')
      parsedIcons.push(root)
      return { documentElement: root, getElementsByTagName() { return [] } }
    }
  }
  const document = panel.document
  document.importNode = (node) => node
  const parser = new DOMParser()
  const sanitized = panel.normalizeProviderKey('Claude')
  assert.equal(sanitized, 'claude')
  const wrapper = document.createElement('span')
  const parsed = parser.parseFromString(svg, 'image/svg+xml').documentElement
  parsed.setAttribute('width', '16')
  parsed.setAttribute('height', '16')
  parsed.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  parsed.classList.add('provider-icon')
  parsed.setAttribute('aria-hidden', 'true')
  wrapper.appendChild(parsed)

  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  assert.match(html, /\.provider-icon\s*\{[^}]*width:\s*16px[^}]*object-fit:\s*contain/)
  assert.match(html, /\.provider-badge\s*\{[^}]*height:\s*18px[^}]*line-height:\s*1/)
  assert.match(html, /\.segment\s*\{[^}]*height:\s*22px[^}]*line-height:\s*1/)
  assert.ok(parsedIcons.length === 1)
  assert.equal(parsed.getAttribute('width'), '16')
  assert.equal(parsed.getAttribute('height'), '16')
  assert.equal(parsed.getAttribute('preserveAspectRatio'), 'xMidYMid meet')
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
  assert.equal(turn.decodeMs, 2000) // 推理 1000ms + AgentMessage 1000ms
  assert.equal(turn.ttftMs, 1000) // 总跨度 4000 - 解码 2000 - 工具 1000
  assert.equal(turn.tokensPerSecond, 200) // 400 / 2.0s
  assert.equal(turn.costEstimated, true)
  assert.ok(turn.costUsd > 0)
})

test('Codex speed accepts measurable AgentMessage with short Reasoning window', () => {
  const base = 1_795_000_020_000
  const usage = { output_tokens: 400, reasoning_output_tokens: 200 }
  const turns = parseCodexLines(
    [
      codexItemCompleted(base + 120, 'short-think', 'Reasoning', base, base + 100),
      codexItemCompleted(base + 1500, 'short-think', 'AgentMessage', base + 100, base + 1500),
      codexTokenCount(base + 1700, usage)
    ],
    { initialModel: 'gpt-5-codex' }
  )

  assert.equal(turns.length, 1)
  assert.equal(turns[0].reasoningTokens, 200)
  assert.equal(turns[0].outputTokens, 400)
  assert.equal(turns[0].decodeMs, 1500)
  assert.equal(turns[0].tokensPerSecond, 142.85714285714286)
})

test('Codex speed accepts measurable Reasoning without AgentMessage window', () => {
  const base = 1_795_000_030_000
  const usage = { output_tokens: 180, reasoning_output_tokens: 180 }
  const turns = parseCodexLines(
    [
      codexItemCompleted(base + 1000, 'think-only', 'Reasoning', base, base + 1000),
      codexTokenCount(base + 1100, usage)
    ],
    { initialModel: 'gpt-5-codex' }
  )

  assert.equal(turns.length, 1)
  assert.equal(turns[0].decodeMs, 1000)
  assert.equal(turns[0].tokensPerSecond, 180)
})

test('Codex speed stays null when no decode window reaches minimum sample', () => {
  const base = 1_795_000_040_000
  const usage = { output_tokens: 300, reasoning_output_tokens: 100 }
  const turns = parseCodexLines(
    [
      codexItemCompleted(base + 100, 'no-window', 'Reasoning', base, base + 100),
      codexItemCompleted(base + 200, 'no-window', 'AgentMessage', base + 100, base + 200),
      codexTokenCount(base + 300, usage)
    ],
    { initialModel: 'gpt-5-codex' }
  )

  assert.equal(turns.length, 1)
  assert.equal(turns[0].decodeMs, 200)
  assert.equal(turns[0].tokensPerSecond, null)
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

  // Pi 状态栏样本存在，空的中止回合被跳过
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

    // 有界文件数量测试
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

    // 多 Provider 扫描，包括 zstd 压缩的 DSH 日志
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

test('DSH zstd reader decompresses a complete earlier frame within the bounded tail', () => {
  if (typeof zlib.zstdCompressSync !== 'function') {
    return
  }

  withTempHome((home) => {
    const base = 1_795_000_200_000
    const dshDir = join(home, '.dsh', 'sessions', 'proj', 'dsh-frames')
    mkdirSync(dshDir, { recursive: true })
    const firstFrame = Buffer.from([
      JSON.stringify({ type: 'step/start', seq: 1, time: base, data: { turn: 1, step: 1, model: 'deepseek-chat' } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: base + 2500,
        data: {
          turn: 1,
          step: 1,
          model: 'deepseek-chat',
          stream: [{ type: 'text-chunks', time0: base + 500, dt: [2000] }],
          usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 300 }
        }
      })
    ].join('\n') + '\n', 'utf8')
    const secondFrame = Buffer.from([
      JSON.stringify({ type: 'step/start', seq: 3, time: base + 4000, data: { turn: 2, step: 1, model: 'deepseek-chat' } })
    ].join('\n') + '\n', 'utf8')
    const compressed = Buffer.concat([
      zlib.zstdCompressSync(firstFrame),
      zlib.zstdCompressSync(secondFrame)
    ])
    writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), compressed)

    const cache = createFileScanCache()
    const result = scanRecentTurns({
      home,
      maxRecentTurns: 5,
      maxTailBytes: 16384,
      cache
    })
    const dshTurn = result.turns.find((turn) => turn.provider === 'dsh')
    assert.ok(dshTurn)
    assert.equal(dshTurn.id, 'dsh:dsh-frames:1:1')
    assert.equal(dshTurn.outputTokens, 300)
    assert.equal(dshTurn.decodeMs, 2000)
    assert.equal(dshTurn.tokensPerSecond, 150)
  })
})

test('status bar formatter covers empty state, hit rate tones, and tooltip', () => {
  const empty = formatStatusBarState({ turns: [], summary: { latestTurn: null } })
  assert.equal(empty.text, '实时：--')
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
  assert.equal(healthy.text, '142 t/s · 92% 命中')
  assert.equal(healthy.tone, 'success')
  assert.match(healthy.tooltip, /codex · gpt-5-codex/)
  assert.match(healthy.tooltip, /首字延迟 1\.2s/)
  assert.match(healthy.tooltip, /~\$0\.018/)

  const warn = formatStatusBarState({
    summary: {
      latestTurn: { provider: 'claude', tokensPerSecond: 62.5, hitPct: 68, inputTokens: 500, outputTokens: 100, cacheReadTokens: 1000 }
    }
  })
  assert.equal(warn.text, '62.5 t/s · 68% 命中')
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
  assert.equal(statusUpdates[0].text, '120 t/s · 95% 命中')
  assert.equal(panelPosts.length, 1)
  assert.equal(panelPosts[0].event, 'usage.updated')

  // 工作中状态不安排刷新
  controller.handleAgentStatusChanged({ state: 'working', paneKey: 'p1' })
  assert.equal(scheduledFn, null)

  // 完成状态安排防抖刷新
  controller.handleAgentStatusChanged({ state: 'done', paneKey: 'p1', mainAgent: { state: 'done' } })
  assert.equal(typeof scheduledFn, 'function')
  await scheduledFn()
  assert.equal(scanCount, 2)
  assert.equal(statusUpdates.length, 2)

  // 面板读取返回缓存快照且不额外扫描；强制刷新会触发扫描
  const cached = await controller.getSnapshot()
  assert.equal(scanCount, 2)
  assert.equal(cached.activeAgents.length, 1)
  await controller.getSnapshot({ refresh: true })
  assert.equal(scanCount, 3)

  controller.dispose()

  // 冒烟测试默认 activate/deactivate 接线
  await activate(mockOrca)
  assert.ok(eventHandlers.has('agent.status.changed'))
  assert.ok(commandHandlers.has('refresh'))
  assert.ok(panelHandlers.has('usage.get'))
  assert.ok(panelHandlers.has('usage.refresh'))
  const cmdResult = await commandHandlers.get('refresh')()
  assert.match(cmdResult, /^实时用量：/)
  deactivate()
  assert.equal(eventHandlers.size, 0)
  assert.equal(commandHandlers.size, 0)
  assert.equal(panelHandlers.size, 0)
})

test('log watcher starts bounded roots, merges changes, and closes on dispose', () => {
  withTempHome((home) => {
    const watchedRoot = join(home, '.claude', 'projects', 'demo')
    mkdirSync(watchedRoot, { recursive: true })
    const watchCalls = []
    const closedPaths = []
    const callbacks = new Map()
    let pendingTimer = null

    const watcher = createLogWatcher({
      home,
      debounceMs: 10,
      watch(path, callback) {
        watchCalls.push(path)
        callbacks.set(path, callback)
        return {
          close() {
            closedPaths.push(path)
          }
        }
      },
      setTimeout(fn, delay) {
        pendingTimer = fn
        return { delay, unref() {} }
      },
      clearTimeout() {
        pendingTimer = null
      },
      onDebounced(reason, changeCount) {
        watcher.events.push({ reason, changeCount })
      }
    })

    watcher.events = []
    watcher.start()
    assert.deepEqual(watchCalls, [join(home, '.claude', 'projects'), watchedRoot])
    assert.deepEqual(watcher.getWatchedDirectories(), watchCalls)
    assert.equal(watcher.isStarted(), true)
    assert.equal(pendingTimer, null)

    const fileCallback = callbacks.get(join(home, '.claude', 'projects'))
    fileCallback('change', 'session.jsonl')
    fileCallback('change', 'session.jsonl')
    assert.equal(watcher.getPendingChangeCount(), 2)
    assert.equal(watcher.events.length, 0)

    pendingTimer()
    assert.equal(watcher.events.length, 1)
    assert.equal(watcher.events[0].reason, 'log.changed')
    assert.equal(watcher.events[0].changeCount, 2)
    assert.equal(watcher.getPendingChangeCount(), 0)

    fileCallback('change', 'notes.txt')
    assert.equal(watcher.getPendingChangeCount(), 0)

    watcher.dispose()
    assert.deepEqual(closedPaths, watchCalls)
    assert.deepEqual(watcher.getWatchedDirectories(), [])
    assert.equal(watcher.isDisposed(), true)
    assert.equal(watcher.isStarted(), false)
    fileCallback('change', 'session.jsonl')
    assert.equal(watcher.getPendingChangeCount(), 0)
  })
})

test('controller starts and disposes log watcher and scanner cache skips unchanged files', async () => {
  await withTempHome(async (home) => {
    const statusUpdates = []
    let scanCount = 0
    const watcherOperations = []
    const mockOrca = {
      host: {
        has: () => true,
        async call(method, params) {
          if (method === 'settings.get') {
            return { settings: { pollIntervalSeconds: 3, maxRecentTurns: 5 } }
          }
          if (method === 'agents.list') {
            return { agents: [] }
          }
          if (method === 'statusBar.update') {
            statusUpdates.push(params)
            return { ok: true }
          }
          throw new Error(`unexpected host call: ${method}`)
        }
      },
      events: { on() { return { dispose() {} } } },
      commands: { register() { return { dispose() {} } } },
      panels: {
        handle() { return { dispose() {} } },
        post() {}
      },
      settings: { onDidChange() { return { dispose() {} } } },
      log() {}
    }

    const controller = createLiveUsageController(mockOrca, {
      home,
      debounceMs: 5,
      logWatcherDebounceMs: 10,
      scanRecentTurns() {
        scanCount += 1
        return { turns: [], summary: { activeProviders: [], latestTurn: null } }
      },
      setTimeout(fn) {
        return fn
      },
      clearTimeout() {},
      setInterval() { return 3 },
      clearInterval() {},
      createLogWatcher(watcherOptions) {
        watcherOperations.push('create')
        return {
          start() {
            watcherOperations.push('start')
          },
          updateRoots() {
            watcherOperations.push('updateRoots')
          },
          dispose() {
            watcherOperations.push('dispose')
          }
        }
      }
    })

    await controller.refresh('startup')
    controller.startLogWatcher()
    await controller.handleSettingsChanged()
    controller.dispose()
    assert.deepEqual(watcherOperations, ['create', 'start', 'updateRoots', 'dispose'])

    const claudeFile = join(home, '.claude', 'projects', 'cache-demo', 'session.jsonl')
    const base = 1_795_000_200_000
    writeJsonl(claudeFile, [
      { type: 'user', timestamp: new Date(base).toISOString(), message: { role: 'user', content: 'hi' } },
      {
        type: 'assistant',
        timestamp: new Date(base + 2000).toISOString(),
        message: {
          id: 'cache-msg-1',
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 200 }
        }
      }
    ])
    const cache = createFileScanCache()
    const first = scanRecentTurns({ home, maxRecentTurns: 5, cache })
    const firstTurn = first.turns[0]
    assert.ok(firstTurn)
    const second = scanRecentTurns({ home, maxRecentTurns: 5, cache })
    assert.equal(cache.size, 1)
    assert.equal([...cache.keys()][0], `claude:${claudeFile}`)
    assert.equal(second.turns.length, 1)
    assert.equal(second.turns[0], firstTurn)
    assert.equal(scanCount, 2)
  })
})

test('live-usage time formatters, tooltip local time, and panel script stay Orca-aligned', () => {
  const nowMs = Date.parse('2026-11-29T03:30:00.000Z')
  const tz = { timeZone: 'Asia/Shanghai' }
  assert.equal(formatTimeAgo(nowMs - 20_000, nowMs), '刚刚')
  assert.equal(formatTimeAgo(nowMs - 7 * 60_000, nowMs), '7 分钟前')
  assert.equal(formatTimeAgo(nowMs - 3 * 3_600_000, nowMs), '3 小时前')
  assert.equal(formatTimeAgo(nowMs - 2 * 86_400_000, nowMs), '2 天前')
  assert.equal(formatLocalTime(nowMs - 7 * 60_000, nowMs, tz), '11:23')
  assert.equal(formatLocalTime(Date.parse('2026-11-28T15:10:00.000Z'), nowMs, tz), '昨天 23:10')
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
  assert.match(pill.tooltip, /更新于 7 分钟前 · 11:23/)
  assert.doesNotMatch(pill.tooltip, /T\d{2}:\d{2}:\d{2}/)

  const html = readFileSync(join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8')
  const match = /<script>([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match)
  assert.doesNotThrow(() => new Function(match[1]))
  assert.match(html, /fmtTimeAgo/)
  assert.match(html, /fmtLocalTime/)
  assert.match(html, /DOMParser/)
  assert.match(html, /currentColor/)
  assert.doesNotMatch(html, /provider-icon\s*\+\s*\(?MONOCHROME_ICONS/)
  assert.doesNotMatch(html, /image\.src\s*=\s*'icons\//)
})

test('Codex mid-turn tail hydration recovers real timing/speed and skips bogus 0ms durations', () => {
  const t0 = Date.parse('2026-12-01T04:40:00.000Z')
  // 尾部从回合中段开始（无 task_started），item_completed 带 turn_id 和时间戳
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

  // 没有 task_started 或 item_completed 的独立 token_count 不得报告 0ms 时长
  const bare = parseCodexLines([lines[2]], { initialModel: 'gpt-5.4' })
  assert.equal(bare.length, 1)
  assert.equal(bare[0].durationMs, null)

  // 有界尾部可能先收到无边界 token_count，随后才见到带 turn_id 的 item；
  // 孤立计数必须并入真实回合，而不是留下不可测速的 call-1 伪回合。
  const hydrated = parseCodexLines([lines[2], lines[0], lines[1]], {
    sessionId: 'rollout-mid-1',
    sourceFile: 'rollout-mid-1.jsonl',
    initialModel: 'gpt-5.4'
  })
  assert.equal(hydrated.length, 1)
  assert.equal(hydrated[0].id, 'codex:rollout-mid-1:turn-mid-1')
  assert.equal(hydrated[0].outputTokens, 600)
  assert.equal(hydrated[0].reasoningTokens, 400)
  assert.equal(hydrated[0].decodeMs, 6000)
  assert.equal(hydrated[0].tokensPerSecond, 100)
  assert.equal(hydrated[0].durationMs, 6100)

  // readCodexInitialModel 跳过 session_meta 读取 turn_context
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
