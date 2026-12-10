import { watch } from 'node:fs'
import { join } from 'node:path'
import { basename } from 'node:path'
import { defaultLogWatcherRoots, findWatchDirectories } from './scanner.mjs'

const DEFAULT_LOG_DEBOUNCE_MS = 150
const DEFAULT_MAX_WATCHED_DIRECTORIES = 128

const LOG_ROOT_SPECS = [
  { provider: 'claude', path: ['.claude', 'projects'], maxDepth: 2 },
  { provider: 'codex', path: ['.codex', 'sessions'], maxDepth: 4 },
  { provider: 'codex-archive', path: ['.codex', 'archived_sessions'], maxDepth: 4 },
  { provider: 'pi', path: ['.pi', 'agent', 'sessions'], maxDepth: 2 },
  { provider: 'grok', path: ['.grok', 'sessions'], maxDepth: 3 },
  { provider: 'dsh', path: ['.dsh', 'sessions'], maxDepth: 3 },
  { provider: 'droid', path: ['.factory', 'sessions'], maxDepth: 2 }
]

function isLogFileName(filename) {
  if (typeof filename !== 'string') {
    return true
  }
  return basename(filename).endsWith('.jsonl')
    || basename(filename).endsWith('.json')
    || basename(filename).endsWith('.zstd')
}

/**
 * Watches the bounded provider directories already covered by scanRecentTurns.
 * Changes are merged until the directory activity has been quiet for one debounce window.
 */
export function createLogWatcher(options = {}) {
  const home = options.home
  const roots = Array.isArray(options.roots) ? options.roots : null
  const watchFn = options.watch ?? watch
  const setTimeoutFn = options.setTimeout ?? setTimeout
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout
  const onDebounced = options.onDebounced ?? (() => {})
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_LOG_DEBOUNCE_MS)
  const maxWatchedDirectories = Math.max(
    LOG_ROOT_SPECS.length,
    options.maxWatchedDirectories ?? DEFAULT_MAX_WATCHED_DIRECTORIES
  )

  let disposed = false
  let started = false
  let debounceTimer = null
  let pendingChangeCount = 0
  const watchers = new Map()

  function clearDebounceTimer() {
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer)
      debounceTimer = null
    }
  }

  function flushDebouncedChanges() {
    debounceTimer = null
    const changeCount = pendingChangeCount
    pendingChangeCount = 0
    onDebounced('log.changed', changeCount)
  }

  function scheduleRefresh() {
    if (disposed) {
      return
    }
    pendingChangeCount += 1
    clearDebounceTimer()
    debounceTimer = setTimeoutFn(flushDebouncedChanges, debounceMs)
    if (debounceTimer && typeof debounceTimer.unref === 'function') {
      debounceTimer.unref()
    }
  }

  function closeWatcher(path) {
    const watcher = watchers.get(path)
    if (!watcher) {
      return
    }
    watchers.delete(path)
    try {
      watcher.close()
    } catch {
      // Ignore watchers closed by the platform while disposing.
    }
  }

  function updateRoots(nextHome = home) {
    if (disposed) {
      return new Set()
    }
    const nextRoots = new Set()
    if (roots) {
      for (const root of roots) {
        nextRoots.add(root)
      }
    } else {
      for (const spec of defaultLogWatcherRoots(nextHome)) {
        const root = spec.root
        const directories = findWatchDirectories(root, {
          maxDepth: spec.maxDepth,
          maxDirectories: Math.max(1, Math.floor(maxWatchedDirectories / LOG_ROOT_SPECS.length)),
          matchFile: undefined
        })
        for (const directory of directories) {
          nextRoots.add(directory.path)
        }
      }
    }

    for (const path of [...watchers.keys()]) {
      if (!nextRoots.has(path)) {
        closeWatcher(path)
      }
    }

    for (const path of nextRoots) {
      if (watchers.has(path)) {
        continue
      }
      try {
        const watcher = watchFn(path, (eventType, filename) => {
          if (!isLogFileName(filename)) {
            return
          }
          scheduleRefresh()
        })
        watchers.set(path, watcher)
        started = true
      } catch (error) {
        options.onWatchError?.(path, error)
      }
    }

    return new Set(watchers.keys())
  }

  function dispose() {
    disposed = true
    started = false
    clearDebounceTimer()
    pendingChangeCount = 0
    for (const path of [...watchers.keys()]) {
      closeWatcher(path)
    }
  }

  return {
    dispose,
    getPendingChangeCount: () => pendingChangeCount,
    getWatchedDirectories: () => [...watchers.keys()],
    handleEvent: scheduleRefresh,
    isDisposed: () => disposed,
    isStarted: () => started,
    start: () => updateRoots(home),
    updateRoots
  }
}
