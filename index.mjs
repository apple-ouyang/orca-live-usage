import { formatStatusBarState } from './metrics.mjs'
import { homedir } from 'node:os'
import { createLogWatcher } from './log-watcher.mjs'
import {
  DEFAULT_MAX_RECENT_TURNS,
  createFileScanCache,
  scanRecentTurns
} from './scanner.mjs'

const DEFAULT_POLL_INTERVAL_SECONDS = 10
const FALLBACK_POLL_INTERVAL_SECONDS = 60
const LOG_WATCH_DEBOUNCE_MS = 150
const MIN_POLL_INTERVAL_SECONDS = 3
const MAX_POLL_INTERVAL_SECONDS = 120
const MIN_RECENT_TURNS = 5
const MAX_RECENT_TURNS = 50
const STATUS_CHANGE_DEBOUNCE_MS = 350
const STATUS_BAR_ITEM_ID = 'live-usage-pill'
const PROVIDER_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  pi: 'Pi',
  grok: 'Grok',
  dsh: 'DSH',
  droid: 'Droid'
}
const VALID_UI_LANGUAGES = new Set(['auto', 'en', 'zh-CN'])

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
  const createWatcherFn = options.createLogWatcher ?? createLogWatcher
  const defaultWatcherHome = options.logWatcherHome ?? options.home ?? homedir()
  const logWatcherDebounceMs = options.logWatcherDebounceMs ?? LOG_WATCH_DEBOUNCE_MS

  const cache = createFileScanCache()
  let config = {
    uiLanguage: 'auto',
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    maxRecentTurns: DEFAULT_MAX_RECENT_TURNS
  }
  let latestSnapshot = null
  let pollTimer = null
  let debounceTimer = null
  let disposed = false
  let inFlightRefresh = null
  let logWatcher = null

  async function loadConfig() {
    let settings = {}
    try {
      const response = await orca.host.call('settings.get')
      if (response && typeof response.settings === 'object' && response.settings !== null) {
        settings = response.settings
      }
    } catch {
      // 设置不可用或未初始化时回退到默认值。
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
      // 没有已挂载面板或宿主桥不可用时忽略。
    }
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
      snapshot.summary.activeProviders = snapshot.summary.activeProviders.map(
        (provider) => PROVIDER_LABELS[provider] ?? provider
      )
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
    const intervalMs = Math.max(
      FALLBACK_POLL_INTERVAL_SECONDS,
      config.pollIntervalSeconds
    ) * 1000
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
    // Agent 完成或结束回合时，立即触发一次短防抖刷新。
    if (state === 'done' || mainState === 'done' || state === 'waiting' || mainState === 'waiting') {
      scheduleDebouncedRefresh('agent.status.changed')
    }
  }

  async function handleSettingsChanged() {
    await loadConfig()
    startPolling()
    logWatcher?.updateRoots()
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
    logWatcher?.dispose()
    logWatcher = null
    if (pollTimer !== null) {
      clearIntervalFn(pollTimer)
      pollTimer = null
    }
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer)
      debounceTimer = null
    }
  }

  function startLogWatcher() {
    logWatcher = createWatcherFn({
      home: defaultWatcherHome,
      debounceMs: logWatcherDebounceMs,
      maxWatchedDirectories: options.maxWatchedDirectories,
      watch: options.watch,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      onWatchError: (path, error) => {
        orca.log?.(`[live-usage-status] watcher unavailable for ${path}: ${error?.message ?? String(error)}`)
      },
      onDebounced: (reason) => {
        scheduleDebouncedRefresh(reason)
      }
    })
    logWatcher.start()
  }

  return {
    loadConfig,
    refresh,
    startPolling,
    startLogWatcher,
    handleAgentStatusChanged,
    handleSettingsChanged,
    getSnapshot,
    getLatestSnapshot: () => latestSnapshot,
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
      return `实时用量：${pill.text}`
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
  activeController.startLogWatcher()
  activeController.startPolling()
  orca.log('[live-usage-status] ready')
}

export function deactivate() {
  for (const disposable of activeDisposables) {
    try {
      disposable?.dispose?.()
    } catch {
      // 忽略关闭阶段的清理错误。
    }
  }
  activeDisposables = []
  activeController?.dispose()
  activeController = null
}
