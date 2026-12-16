import { formatStatusBarState } from './metrics.mjs'
import {
  DEFAULT_MAX_RECENT_TURNS,
  createFileScanCache,
  scanRecentTurns
} from './scanner.mjs'

const DEFAULT_POLL_INTERVAL_SECONDS = 10
const MIN_POLL_INTERVAL_SECONDS = 3
const MAX_POLL_INTERVAL_SECONDS = 120
const MIN_RECENT_TURNS = 5
const MAX_RECENT_TURNS = 50
const STATUS_CHANGE_DEBOUNCE_MS = 350
const STATUS_BAR_ITEM_ID = 'live-usage-pill'
const VALID_UI_LANGUAGES = new Set(['auto', 'en', 'zh-CN'])
const HISTORY_MAX_TURNS = 200
const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000
const HISTORY_STORAGE_KEY = 'turnHistory.v1'

function normalizeUiLanguage(value) {
  return typeof value === 'string' && VALID_UI_LANGUAGES.has(value) ? value : 'auto'
}

function clampInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function createLiveUsageController(orca, options = {}) {
  const scanFn = options.scanRecentTurns ?? scanRecentTurns
  const home = options.home
  const setIntervalFn = options.setInterval ?? setInterval
  const clearIntervalFn = options.clearInterval ?? clearInterval
  const setTimeoutFn = options.setTimeout ?? setTimeout
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout
  const debounceMs = options.debounceMs ?? STATUS_CHANGE_DEBOUNCE_MS

  const cache = createFileScanCache()
  const candidateStorage = options.storage ?? orca.storage
  const storageApi =
    candidateStorage && typeof candidateStorage.get === 'function' && typeof candidateStorage.set === 'function'
      ? candidateStorage
      : null
  let config = {
    uiLanguage: 'auto',
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    maxRecentTurns: DEFAULT_MAX_RECENT_TURNS
  }
  let latestSnapshot = null
  let history = []
  let historyLoaded = false
  let pollTimer = null
  let debounceTimer = null
  let disposed = false
  let inFlightRefresh = null

  async function loadConfig() {
    let settings = {}
    try {
      const response = await orca.host.call('settings.get')
      if (response && typeof response.settings === 'object' && response.settings !== null) {
        settings = response.settings
      }
    } catch {
      // Fall back to defaults when settings are unavailable or uninitialized.
    }
    config = {
      uiLanguage: normalizeUiLanguage(settings.uiLanguage),
      pollIntervalSeconds: clampInteger(
        settings.pollIntervalSeconds,
        DEFAULT_POLL_INTERVAL_SECONDS,
        MIN_POLL_INTERVAL_SECONDS,
        MAX_POLL_INTERVAL_SECONDS
      ),
      maxRecentTurns: clampInteger(
        settings.maxRecentTurns,
        DEFAULT_MAX_RECENT_TURNS,
        MIN_RECENT_TURNS,
        MAX_RECENT_TURNS
      )
    }
    return config
  }

  async function readFocusedAgents() {
    if (typeof orca.host?.has === 'function' && !orca.host.has('agents.list')) {
      return []
    }
    try {
      const response = await orca.host.call('agents.list')
      return Array.isArray(response?.agents) ? response.agents : []
    } catch {
      return []
    }
  }

  async function syncStatusBar(snapshot) {
    if (typeof orca.host?.has === 'function' && !orca.host.has('statusBar.update')) {
      return
    }
    const pill = formatStatusBarState(snapshot)
    await orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: pill.text,
        icon: 'activity',
        tone: pill.tone,
        tooltip: pill.tooltip
      })
      .catch(() => {})
  }

  function broadcastToPanels(snapshot) {
    try {
      orca.panels?.post('usage.updated', snapshot)
    } catch {
      // Ignore if no panels are mounted or host bridge is unavailable.
    }
  }

  function sanitizeHistoryEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      return null
    }
    const at = typeof entry.t === 'number' && Number.isFinite(entry.t) ? entry.t : null
    if (at === null || typeof entry.id !== 'string' || entry.id.length === 0) {
      return null
    }
    const metric = (value) =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
    return {
      id: entry.id,
      t: at,
      provider: typeof entry.provider === 'string' ? entry.provider : '',
      tps: metric(entry.tps),
      hit: metric(entry.hit),
      prefill: metric(entry.prefill)
    }
  }

  /** Time-ordered window: drop entries older than HISTORY_MAX_AGE_MS, keep the newest HISTORY_MAX_TURNS. */
  function trimHistory(entries) {
    const cutoff = Date.now() - HISTORY_MAX_AGE_MS
    const kept = entries.filter((entry) => entry.t >= cutoff)
    kept.sort((a, b) => a.t - b.t)
    return kept.slice(-HISTORY_MAX_TURNS)
  }

  async function loadHistory() {
    if (historyLoaded) {
      return history
    }
    historyLoaded = true
    if (!storageApi) {
      return history
    }
    try {
      const raw = await storageApi.get(HISTORY_STORAGE_KEY)
      if (raw && Array.isArray(raw.turns)) {
        history = trimHistory(raw.turns.map(sanitizeHistoryEntry).filter(Boolean))
      }
    } catch {
      // Corrupt or unavailable storage: start with an empty in-memory history.
    }
    return history
  }

  async function saveHistory() {
    if (!storageApi) {
      return
    }
    try {
      await storageApi.set(HISTORY_STORAGE_KEY, { v: 1, turns: history })
    } catch (error) {
      orca.log?.(`[live-usage-status] history persist failed: ${error?.message ?? String(error)}`)
    }
  }

  /** Merge snapshot turns into the bounded history; returns true when history changed. */
  function mergeTurnHistory(snapshot) {
    const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : []
    if (turns.length === 0) {
      return false
    }
    const byId = new Map()
    for (const entry of history) {
      byId.set(entry.id, entry)
    }
    let changed = false
    for (const turn of turns) {
      if (!turn || typeof turn.id !== 'string' || turn.id.length === 0) {
        continue
      }
      const endedAt = typeof turn.endedAt === 'number' && Number.isFinite(turn.endedAt) ? turn.endedAt : null
      if (endedAt === null) {
        continue
      }
      const metric = (value) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
      const next = {
        id: turn.id,
        t: endedAt,
        provider: typeof turn.provider === 'string' ? turn.provider : '',
        tps: metric(turn.tokensPerSecond),
        hit: metric(turn.hitPct),
        prefill: metric(turn.prefillTokens)
      }
      const existing = byId.get(next.id)
      if (!existing || existing.t !== next.t || existing.tps !== next.tps || existing.hit !== next.hit || existing.prefill !== next.prefill) {
        changed = true
      }
      byId.set(next.id, next)
    }
    if (!changed) {
      return false
    }
    history = trimHistory([...byId.values()])
    return true
  }

  async function refresh(reason = 'poll') {
    if (disposed) {
      return latestSnapshot
    }
    if (inFlightRefresh) {
      return inFlightRefresh
    }
    inFlightRefresh = (async () => {
      await loadConfig()
      const [scanResult, activeAgents] = await Promise.all([
        Promise.resolve().then(() =>
          scanFn({
            home,
            maxRecentTurns: config.maxRecentTurns,
            cache
          })
        ),
        readFocusedAgents()
      ])
      const snapshot = {
        ...scanResult,
        activeAgents,
        config: { ...config },
        reason
      }
      await loadHistory()
      if (mergeTurnHistory(snapshot)) {
        void saveHistory()
      }
      snapshot.history = history
      latestSnapshot = snapshot
      await syncStatusBar(snapshot)
      broadcastToPanels(snapshot)
      return snapshot
    })()

    try {
      return await inFlightRefresh
    } finally {
      inFlightRefresh = null
    }
  }

  function startPolling() {
    if (pollTimer !== null) {
      clearIntervalFn(pollTimer)
      pollTimer = null
    }
    if (disposed) {
      return
    }
    const intervalMs = config.pollIntervalSeconds * 1000
    pollTimer = setIntervalFn(() => {
      void refresh('poll').catch((error) => {
        orca.log?.(`[live-usage-status] poll failed: ${error?.message ?? String(error)}`)
      })
    }, intervalMs)
    if (pollTimer && typeof pollTimer.unref === 'function') {
      pollTimer.unref()
    }
  }

  function scheduleDebouncedRefresh(reason) {
    if (disposed) {
      return
    }
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer)
    }
    debounceTimer = setTimeoutFn(() => {
      debounceTimer = null
      return refresh(reason).catch((error) => {
        orca.log?.(`[live-usage-status] refresh failed: ${error?.message ?? String(error)}`)
      })
    }, debounceMs)
    if (debounceTimer && typeof debounceTimer.unref === 'function') {
      debounceTimer.unref()
    }
  }

  function handleAgentStatusChanged(payload) {
    if (disposed || !payload || typeof payload !== 'object') {
      return
    }
    const state = payload.state
    const mainState = payload.mainAgent?.state
    // Trigger an immediate (briefly debounced) refresh whenever an agent completes or settles a turn.
    if (state === 'done' || mainState === 'done' || state === 'waiting' || mainState === 'waiting') {
      scheduleDebouncedRefresh('agent.status.changed')
    }
  }

  async function handleSettingsChanged() {
    const prevInterval = config.pollIntervalSeconds
    await loadConfig()
    if (config.pollIntervalSeconds !== prevInterval) {
      startPolling()
    }
    await refresh('settings.changed')
  }

  async function getSnapshot(input) {
    if (input && typeof input === 'object' && input.refresh === true) {
      return refresh('panel.refresh')
    }
    if (latestSnapshot === null) {
      return refresh('panel.init')
    }
    return latestSnapshot
  }

  function dispose() {
    disposed = true
    if (pollTimer !== null) {
      clearIntervalFn(pollTimer)
      pollTimer = null
    }
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer)
      debounceTimer = null
    }
  }

  return {
    loadConfig,
    refresh,
    startPolling,
    handleAgentStatusChanged,
    handleSettingsChanged,
    getSnapshot,
    getLatestSnapshot: () => latestSnapshot,
    getHistory: () => history,
    dispose
  }
}

let activeController = null
let activeDisposables = []

export default async function activate(orca) {
  activeController = createLiveUsageController(orca)
  activeDisposables = []

  activeDisposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      activeController?.handleAgentStatusChanged(payload)
    })
  )

  activeDisposables.push(
    orca.commands.register('refresh', async () => {
      const snapshot = await activeController.refresh('command')
      const pill = formatStatusBarState(snapshot)
      return `Live Usage: ${pill.text}`
    })
  )

  if (orca.panels && typeof orca.panels.handle === 'function') {
    activeDisposables.push(
      orca.panels.handle('usage.get', (input) => activeController.getSnapshot(input))
    )
    activeDisposables.push(
      orca.panels.handle('usage.refresh', () => activeController.refresh('panel.refresh'))
    )
  }

  if (orca.settings && typeof orca.settings.onDidChange === 'function') {
    activeDisposables.push(
      orca.settings.onDidChange(() => {
        void activeController?.handleSettingsChanged()
      })
    )
  }

  await activeController.refresh('startup')
  activeController.startPolling()
  orca.log('[live-usage-status] ready')
}

export function deactivate() {
  for (const disposable of activeDisposables) {
    try {
      disposable?.dispose?.()
    } catch {
      // Ignore cleanup errors on shutdown.
    }
  }
  activeDisposables = []
  activeController?.dispose()
  activeController = null
}
