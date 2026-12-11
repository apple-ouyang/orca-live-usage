import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as zlib from 'node:zlib'
import {
  MIN_SAMPLE_MS,
  asNonNegativeNumber,
  computeDecodeTps,
  computeHitRate,
  estimateCostUsd,
  optionalNonNegativeNumber,
  parseTimestampMs,
  unionMs
} from './metrics.mjs'

export const DEFAULT_MAX_RECENT_TURNS = 15
export const DEFAULT_MAX_FILES_PER_PROVIDER = 8
export const DEFAULT_MAX_TAIL_BYTES = 256 * 1024
const DSH_MAX_TAIL_BYTES = 16 * 1024
const MAX_ZSTD_FILE_BYTES = 4 * 1024 * 1024
const MAX_SCAN_DEPTH = 4
const MAX_ENTRIES_PER_DIR = 250
const MAX_WATCH_DIRS_PER_ROOT = 128
const MAX_HEAD_BYTES_FOR_CODEX_MODEL = 8 * 1024
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const CODEX_TOOL_ITEMS = new Set([
  'CommandExecution',
  'McpToolCall',
  'FileChange',
  'WebSearch',
  'SubAgentActivity',
  'CollabAgentToolCall',
  'ImageView'
])

/**
 * 最多读取 JSONL 文件尾部 `maxBytes`，并解析其中每行完整的 JSON 对象。
 * 文件超过 `maxBytes` 时，完整丢弃第一条可能被截断的行。
 */
export function readBoundedTailJsonl(filePath, maxBytes = DEFAULT_MAX_TAIL_BYTES) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    const size = stat.size
    if (size <= 0) {
      return { lines: [], truncated: false, size: 0, mtimeMs: stat.mtimeMs }
    }
    const readSize = Math.min(size, maxBytes)
    const startOffset = size - readSize
    const buffer = Buffer.allocUnsafe(readSize)
    let bytesRead = 0
    while (bytesRead < readSize) {
      const n = readSync(fd, buffer, bytesRead, readSize - bytesRead, startOffset + bytesRead)
      if (n <= 0) {
        break
      }
      bytesRead += n
    }
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    const truncated = startOffset > 0
    if (truncated) {
      const firstNewline = text.indexOf('\n')
      if (firstNewline === -1) {
        return { lines: [], truncated: true, size, mtimeMs: stat.mtimeMs }
      }
      text = text.slice(firstNewline + 1)
    }
    const lines = []
    for (const rawLine of text.split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed[0] !== '{') {
        continue
      }
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          lines.push(parsed)
        }
      } catch {
        // Agent 写入过程中忽略不完整或损坏的尾部行。
      }
    }
    return { lines, truncated, size, mtimeMs: stat.mtimeMs }
  } catch {
    return { lines: [], truncated: false, size: 0, mtimeMs: 0 }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭错误。
      }
    }
  }
}

/**
 * 读取 JSONL 文件首行（最多 8 KiB），提取 sessionId 和模型等头部元数据。
 */
function readFirstJsonLine(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(8192)
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n <= 0) {
      return null
    }
    const first = buf.subarray(0, n).toString('utf8').split('\n', 1)[0]?.trim()
    if (!first || first[0] !== '{') {
      return null
    }
    const parsed = JSON.parse(first)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭错误。
      }
    }
  }
}

/**
 * 读取 Codex rollout JSONL 头部 8 KiB，定位首个模型字段；
 * 该字段仅作为有界尾部解析的兜底种子。
 */
export function readCodexInitialModel(filePath) {
  let fd
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    const readSize = Math.min(stat.size, MAX_HEAD_BYTES_FOR_CODEX_MODEL)
    const buf = Buffer.allocUnsafe(readSize)
    let bytesRead = 0
    while (bytesRead < readSize) {
      const n = readSync(fd, buf, bytesRead, readSize - bytesRead, bytesRead)
      if (n <= 0) {
        break
      }
      bytesRead += n
    }
    if (bytesRead <= 0) {
      return null
    }
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const rawLines = text.split('\n')
    const limit = Math.min(rawLines.length, 40)
    for (let i = 0; i < limit; i++) {
      const trimmed = rawLines[i].trim()
      if (!trimmed || trimmed[0] !== '{') {
        continue
      }
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object') {
          continue
        }
        const payloadModel = parsed.payload?.model
        if (typeof payloadModel === 'string' && payloadModel) {
          return payloadModel
        }
        const model = parsed.model
        if (typeof model === 'string' && model) {
          return model
        }
      } catch {
        // 忽略尾部窗口中可能截断的最后一行。
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 忽略关闭错误。
      }
    }
  }
}

function safeStat(filePath) {
  try {
    return statSync(filePath)
  } catch {
    return null
  }
}

/**
 * 有界遍历目录，按修改时间倒序返回最新匹配文件。
 * 限制递归深度和单目录条目数，避免大目录拖慢扫描。
 */
export function findRecentFiles(rootDir, options = {}) {
  if (!existsSync(rootDir)) {
    return []
  }
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES_PER_PROVIDER
  const maxEntriesPerDir = options.maxEntriesPerDir ?? MAX_ENTRIES_PER_DIR
  const matchFile = options.matchFile ?? ((name) => name.endsWith('.jsonl'))

  const candidates = []

  function walk(dir, depth) {
    if (depth > maxDepth) {
      return
    }
    let dirents
    try {
      dirents = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    const subdirs = []
    let inspected = 0
    for (const dirent of dirents) {
      if (inspected >= maxEntriesPerDir) {
        break
      }
      inspected += 1
      const fullPath = join(dir, dirent.name)
      if (dirent.isDirectory()) {
        if (depth < maxDepth) {
          const st = safeStat(fullPath)
          if (st) {
            subdirs.push({ path: fullPath, mtimeMs: st.mtimeMs })
          }
        }
      } else if (dirent.isFile() && matchFile(dirent.name, fullPath)) {
        const st = safeStat(fullPath)
        if (st && st.size > 0) {
          candidates.push({ path: fullPath, mtimeMs: st.mtimeMs, size: st.size })
        }
      }
    }

    // 优先访问最近修改的子目录，并在深层限制遍历宽度。
    subdirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const dirLimit = depth === 0 ? Math.min(subdirs.length, 48) : Math.min(subdirs.length, 24)
    for (let i = 0; i < dirLimit; i += 1) {
      walk(subdirs[i].path, depth + 1)
    }
  }

  walk(rootDir, 0)
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates.slice(0, maxFiles)
}

/**
 * 返回覆盖同一 Provider 日志树的有界目录列表。
 * 目录级监听避免逐日志文件挂载监听器，同时保留扫描器的深度和单目录上限。
 */
export function findWatchDirectories(rootDir, options = {}) {
  if (!existsSync(rootDir)) {
    return []
  }
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH
  const maxDirectories = options.maxDirectories ?? MAX_WATCH_DIRS_PER_ROOT
  const maxEntriesPerDir = options.maxEntriesPerDir ?? MAX_ENTRIES_PER_DIR
  const directories = []

  function walk(dir, depth) {
    if (depth > maxDepth || directories.length >= maxDirectories) {
      return
    }
    directories.push({ path: dir, depth })
    let dirents
    try {
      dirents = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    const subdirs = []
    let inspected = 0
    for (const dirent of dirents) {
      if (inspected >= maxEntriesPerDir) {
        break
      }
      inspected += 1
      if (!dirent.isDirectory()) {
        continue
      }
      const fullPath = join(dir, dirent.name)
      const stat = safeStat(fullPath)
      if (depth < maxDepth && stat) {
        subdirs.push({ path: fullPath, mtimeMs: stat.mtimeMs })
      }
    }

    subdirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const dirLimit = depth === 0 ? Math.min(subdirs.length, 48) : Math.min(subdirs.length, 24)
    for (const subdir of subdirs.slice(0, dirLimit)) {
      if (directories.length >= maxDirectories) {
        break
      }
      walk(subdir.path, depth + 1)
    }
  }

  walk(rootDir, 0)
  return directories.slice(0, maxDirectories)
}

function finalizeTurnCost(model, usage, reportedCostUsd) {
  if (typeof reportedCostUsd === 'number' && Number.isFinite(reportedCostUsd) && reportedCostUsd > 0) {
    return { costUsd: reportedCostUsd, costEstimated: false }
  }
  const estimated = estimateCostUsd(model, usage)
  if (estimated !== null) {
    return { costUsd: estimated, costEstimated: true }
  }
  return { costUsd: null, costEstimated: false }
}

/* ────────────────────────────── Claude ────────────────────────────── */

function isClaudeToolResult(message) {
  const content = message?.content
  if (!Array.isArray(content)) {
    return false
  }
  return content.some((part) => part && typeof part === 'object' && part.type === 'tool_result')
}

export function parseClaudeLines(lines, meta = {}) {
  const sessionId = meta.sessionId ?? basename(meta.sourceFile ?? 'claude', '.jsonl')
  const sourceFile = basename(meta.sourceFile ?? `${sessionId}.jsonl`)
  const messages = new Map()
  const order = []
  let prevAt = null
  let lastModel = null
  let prevCostUsd = 0
  let latestCostDelta = null

  for (const line of lines) {
    if (!line || typeof line !== 'object' || line.isMeta === true) {
      continue
    }
    const at = parseTimestampMs(line.timestamp)
    const type = line.type
    const message = line.message && typeof line.message === 'object' ? line.message : null

    if (type === 'cost-state') {
      const total = optionalNonNegativeNumber(line.totalCostUSD)
      if (total !== null && total > prevCostUsd) {
        latestCostDelta = prevCostUsd > 0 ? total - prevCostUsd : total
        prevCostUsd = total
        if (order.length > 0) {
          const lastRecord = messages.get(order[order.length - 1])
          if (lastRecord && lastRecord.reportedCostUsd === null) {
            lastRecord.reportedCostUsd = latestCostDelta
          }
        }
      }
      continue
    }

    if (type === 'user') {
      if (at !== null) {
        prevAt = at
      }
      continue
    }

    if (type !== 'assistant' || !message?.usage || typeof message.usage !== 'object') {
      // 记账行（附件、进度、队列操作等）不推进 prevAt。
      continue
    }

    const usage = message.usage
    const details = usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
      ? usage.output_tokens_details
      : null
    const input = asNonNegativeNumber(usage.input_tokens)
    const cacheRead = asNonNegativeNumber(usage.cache_read_input_tokens)
    const cacheWrite = asNonNegativeNumber(usage.cache_creation_input_tokens)
    const output = asNonNegativeNumber(usage.output_tokens)
    const reasoning = details ? asNonNegativeNumber(details.thinking_tokens) : 0
    if (input + cacheRead + cacheWrite + output === 0) {
      if (at !== null) {
        prevAt = at
      }
      continue
    }

    const model = typeof message.model === 'string' && message.model ? message.model : lastModel
    if (model) {
      lastModel = model
    }

    const id =
      typeof message.id === 'string' && message.id
        ? message.id
        : typeof line.uuid === 'string' && line.uuid
          ? line.uuid
          : `${at ?? 0}:${output}`
    const existing = messages.get(id)
    const startAt = existing ? existing.startAt : prevAt
    const endedAt = at ?? existing?.endedAt ?? meta.fallbackMtimeMs ?? Date.now()
    const stepMs = startAt !== null && endedAt >= startAt ? endedAt - startAt : null

    if (!existing) {
      order.push(id)
    }
    messages.set(id, {
      id,
      model,
      startAt,
      endedAt,
      stepMs,
      inputTokens: Math.max(existing?.inputTokens ?? 0, input),
      cacheReadTokens: Math.max(existing?.cacheReadTokens ?? 0, cacheRead),
      cacheWriteTokens: Math.max(existing?.cacheWriteTokens ?? 0, cacheWrite),
      outputTokens: Math.max(existing?.outputTokens ?? 0, output),
      reasoningTokens: Math.max(existing?.reasoningTokens ?? 0, reasoning),
      reportedCostUsd: existing?.reportedCostUsd ?? null,
      isToolContinuation: isClaudeToolResult(message)
    })

    if (at !== null) {
      prevAt = at
    }
  }

  return order.map((msgId) => {
    const rec = messages.get(msgId)
    const { costUsd, costEstimated } = finalizeTurnCost(rec.model, rec, rec.reportedCostUsd)
    return {
      id: `claude:${sessionId}:${rec.id}`,
      provider: 'claude',
      sessionId,
      model: rec.model,
      tokensPerSecond: computeDecodeTps(rec.outputTokens, rec.stepMs),
      ttftMs: null,
      decodeMs: null,
      durationMs: rec.stepMs,
      hitPct: computeHitRate(rec.inputTokens, rec.cacheReadTokens, rec.cacheWriteTokens),
      inputTokens: rec.inputTokens,
      outputTokens: rec.outputTokens,
      cacheReadTokens: rec.cacheReadTokens,
      cacheWriteTokens: rec.cacheWriteTokens,
      reasoningTokens: rec.reasoningTokens,
      costUsd,
      costEstimated,
      endedAt: rec.endedAt,
      sourceFile
    }
  })
}

/* ────────────────────────────── Codex ────────────────────────────── */

function codexDurationMs(value) {
  if (!value || typeof value !== 'object') {
    return null
  }
  const secs = typeof value.secs === 'number' && Number.isFinite(value.secs) ? value.secs : 0
  const nanos = typeof value.nanos === 'number' && Number.isFinite(value.nanos) ? value.nanos : 0
  const ms = secs * 1000 + nanos / 1e6
  return ms > 0 ? ms : null
}

function codexItemWindow(payload) {
  const item = payload?.item
  if (!item || typeof item !== 'object') {
    return null
  }
  const end = optionalNonNegativeNumber(payload.completed_at_ms)
  const start = optionalNonNegativeNumber(payload.started_at_ms)
  if (start !== null && end !== null && end > start) {
    return [start, end]
  }
  const duration = codexDurationMs(item.duration)
  if (end !== null && duration !== null) {
    return [end - duration, end]
  }
  return null
}

export function parseCodexLines(lines, meta = {}) {
  const sessionId = meta.sessionId ?? basename(meta.sourceFile ?? 'codex', '.jsonl')
  const sourceFile = basename(meta.sourceFile ?? `${sessionId}.jsonl`)
  let model = meta.initialModel ?? null
  let cumulativeOutput = 0
  let cumulativeReasoning = 0
  let openTurnKey = null
  let lastEventAt = 0
  let provisionalCallKey = null
  const turns = new Map()
  const order = []
  const toolStarts = new Map()

  function ensureTurn(key, startedAt, inferred = false) {
    let turn = turns.get(key)
    if (!turn) {
      turn = {
        key,
        model,
        startedAt,
        completedAt: null,
        outputAtStart: inferred ? null : cumulativeOutput,
        reasoningAtStart: inferred ? null : cumulativeReasoning,
        inferred,
        outputTokens: 0,
        reasoningTokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        hasUsage: false,
        think: [],
        out: [],
        itemTool: [],
        pairTool: [],
        lastTokenAt: null
      }
      turns.set(key, turn)
      order.push(key)
    }
    return turn
  }

  function adoptProvisionalCall(target) {
    const provisional = provisionalCallKey ? turns.get(provisionalCallKey) : null
    if (!provisional || provisional === target) {
      return
    }

    if (!target.hasUsage && provisional.hasUsage) {
      target.outputAtStart = provisional.outputAtStart
      target.reasoningAtStart = provisional.reasoningAtStart
      target.outputTokens = provisional.outputTokens
      target.reasoningTokens = provisional.reasoningTokens
      target.inputTokens = provisional.inputTokens
      target.cacheReadTokens = provisional.cacheReadTokens
      target.cacheWriteTokens = provisional.cacheWriteTokens
      target.hasUsage = true
    }
    if (provisional.startedAt > 0 && (target.startedAt <= 0 || provisional.startedAt < target.startedAt)) {
      target.startedAt = provisional.startedAt
    }
    if (provisional.lastTokenAt !== null && provisional.lastTokenAt > (target.lastTokenAt ?? 0)) {
      target.lastTokenAt = provisional.lastTokenAt
    }

    turns.delete(provisional.key)
    const orderIndex = order.indexOf(provisional.key)
    if (orderIndex >= 0) {
      order.splice(orderIndex, 1)
    }
    provisionalCallKey = null
  }

  for (const line of lines) {
    if (!line || typeof line !== 'object') {
      continue
    }
    const payload = line.payload && typeof line.payload === 'object' ? line.payload : null
    if (!payload) {
      continue
    }
    const kind = typeof payload.type === 'string' ? payload.type : ''
    const at = parseTimestampMs(line.timestamp)
    if (at !== null && at > lastEventAt) {
      lastEventAt = at
    }

    if (typeof payload.model === 'string' && payload.model) {
      model = payload.model
    } else if (typeof line.model === 'string' && line.model) {
      model = line.model
    }

    if (kind === 'task_started') {
      const turnId = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : `turn-${order.length + 1}`
      const startedAt = parseTimestampMs(payload.started_at) ?? at ?? lastEventAt
      const turn = ensureTurn(turnId, startedAt)
      if (model) {
        turn.model = model
      }
      openTurnKey = turnId
      continue
    }

    if (kind === 'task_complete' || kind === 'turn_aborted') {
      const turnId = typeof payload.turn_id === 'string' && turns.has(payload.turn_id) ? payload.turn_id : openTurnKey
      const turn = turnId ? turns.get(turnId) : null
      if (turn) {
        turn.completedAt = parseTimestampMs(payload.completed_at) ?? at ?? lastEventAt
        if (turn.outputAtStart !== null && cumulativeOutput > turn.outputAtStart) {
          turn.outputTokens = Math.max(turn.outputTokens, cumulativeOutput - turn.outputAtStart)
        }
        if (turn.reasoningAtStart !== null && cumulativeReasoning > turn.reasoningAtStart) {
          turn.reasoningTokens = Math.max(turn.reasoningTokens, cumulativeReasoning - turn.reasoningAtStart)
        }
      }
      openTurnKey = null
      continue
    }

    if (kind === 'item_completed') {
      const win = codexItemWindow(payload)
      if (win) {
        const itemType = typeof payload.item?.type === 'string' ? payload.item.type : ''
        const explicitTurnId = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : null
        let turnId = explicitTurnId && turns.has(explicitTurnId) ? explicitTurnId : openTurnKey
        if (!turnId && explicitTurnId) {
          // 有界尾部从回合中段开始；用 item_completed 补全回合信息。
          const turn = ensureTurn(explicitTurnId, win[0], true)
          adoptProvisionalCall(turn)
          openTurnKey = explicitTurnId
          turnId = explicitTurnId
        } else if (turnId && provisionalCallKey) {
          adoptProvisionalCall(turns.get(turnId))
        }
        const turn = turnId ? turns.get(turnId) : null
        if (turn) {
          if (win[0] > 0 && (turn.startedAt <= 0 || win[0] < turn.startedAt)) {
            turn.startedAt = win[0]
          }
          if (itemType === 'Reasoning') {
            turn.think.push(win)
          } else if (itemType === 'AgentMessage') {
            turn.out.push(win)
          } else if (CODEX_TOOL_ITEMS.has(itemType)) {
            turn.itemTool.push(win)
          }
        }
      }
      continue
    }

    if (kind === 'function_call' || kind === 'custom_tool_call') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
      if (callId && at !== null) {
        toolStarts.set(callId, at)
      }
      continue
    }

    if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id : ''
      const started = toolStarts.get(callId)
      toolStarts.delete(callId)
      if (started !== undefined && at !== null && at > started && openTurnKey) {
        const turn = turns.get(openTurnKey)
        if (turn) {
          turn.pairTool.push([started, at])
        }
      }
      continue
    }

    if (kind === 'token_count') {
      const info = payload.info && typeof payload.info === 'object' ? payload.info : null
      const total = info?.total_token_usage && typeof info.total_token_usage === 'object' ? info.total_token_usage : null
      const last = info?.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null
      if (total) {
        cumulativeOutput = Math.max(cumulativeOutput, asNonNegativeNumber(total.output_tokens))
        cumulativeReasoning = Math.max(cumulativeReasoning, asNonNegativeNumber(total.reasoning_output_tokens))
      }
      const turnKey = openTurnKey ?? `call-${order.length + 1}`
      const turn = ensureTurn(turnKey, at ?? lastEventAt, openTurnKey === null)
      if (!openTurnKey) {
        provisionalCallKey = turnKey
      }
      if (model && !turn.model) {
        turn.model = model
      }
      if (last) {
        // OpenAI 记账将 cached_input_tokens 包含在 input_tokens 内。
        // Codex 可能对同一次调用发送重复 token_count；记录最近一次的提示/缓存拆分，
        // 并用累计 total_token_usage 增量（必要时回退到 last.output_tokens）计算输出。
        const prompt = asNonNegativeNumber(last.input_tokens)
        const cacheRead = asNonNegativeNumber(last.cached_input_tokens)
        const cacheWrite = asNonNegativeNumber(last.cache_write_input_tokens)
        const freshInput = Math.max(0, prompt - cacheRead)
        const out = asNonNegativeNumber(last.output_tokens)
        const reasoning = asNonNegativeNumber(last.reasoning_output_tokens)
        if (turn.outputAtStart === null) {
          turn.outputAtStart = Math.max(0, cumulativeOutput - out)
        }
        if (turn.reasoningAtStart === null) {
          turn.reasoningAtStart = Math.max(0, cumulativeReasoning - reasoning)
        }
        turn.inputTokens = freshInput
        turn.cacheReadTokens = cacheRead
        turn.cacheWriteTokens = cacheWrite
        const deltaOut = cumulativeOutput > turn.outputAtStart ? cumulativeOutput - turn.outputAtStart : 0
        const deltaReasoning =
          cumulativeReasoning > turn.reasoningAtStart ? cumulativeReasoning - turn.reasoningAtStart : 0
        turn.outputTokens = deltaOut > 0 ? deltaOut : out
        turn.reasoningTokens = deltaReasoning > 0 ? deltaReasoning : reasoning
        turn.hasUsage = true
        turn.lastTokenAt = at ?? turn.lastTokenAt
      }
    }
  }

  const results = []
  for (const key of order) {
    const turn = turns.get(key)
    if (!turn || (!turn.hasUsage && turn.outputTokens === 0)) {
      continue
    }
    const end = turn.completedAt ?? turn.lastTokenAt ?? lastEventAt ?? meta.fallbackMtimeMs ?? Date.now()
    const rawSpan = turn.startedAt > 0 && end >= turn.startedAt ? end - turn.startedAt : null
    const span =
      rawSpan !== null && (rawSpan > 0 || turn.completedAt !== null || turn.think.length > 0 || turn.out.length > 0)
        ? rawSpan
        : null
    const thinkMs = unionMs(turn.think)
    const outMs = unionMs(turn.out)
    const toolMs = unionMs(turn.itemTool.length > 0 ? turn.itemTool : turn.pairTool)
    const decodeMs = thinkMs + outMs
    const nonReasoningTokens = turn.outputTokens - turn.reasoningTokens
    const reasoningTps = thinkMs >= MIN_SAMPLE_MS ? computeDecodeTps(turn.reasoningTokens, thinkMs) : null
    const outputTps =
      outMs >= MIN_SAMPLE_MS && nonReasoningTokens > 0 ? computeDecodeTps(nonReasoningTokens, outMs) : null
    const combinedTps =
      thinkMs >= MIN_SAMPLE_MS && outMs >= MIN_SAMPLE_MS
        ? computeDecodeTps(turn.outputTokens, decodeMs)
        : null
    const tps = combinedTps !== null ? combinedTps : outputTps !== null ? outputTps : reasoningTps
    const ttftMs =
      span !== null && (turn.think.length > 0 || turn.out.length > 0)
        ? Math.max(0, span - decodeMs - toolMs)
        : null
    const { costUsd, costEstimated } = finalizeTurnCost(turn.model ?? model, turn, null)
    results.push({
      id: `codex:${sessionId}:${turn.key}`,
      provider: 'codex',
      sessionId,
      model: turn.model ?? model,
      tokensPerSecond: tps,
      ttftMs,
      decodeMs: decodeMs > 0 ? decodeMs : null,
      durationMs: span,
      hitPct: computeHitRate(turn.inputTokens, turn.cacheReadTokens, turn.cacheWriteTokens),
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheWriteTokens: turn.cacheWriteTokens,
      reasoningTokens: turn.reasoningTokens,
      costUsd,
      costEstimated,
      endedAt: end,
      sourceFile
    })
  }
  return results
}

/* ────────────────────────────── Pi ────────────────────────────── */

export function parsePiLines(lines, meta = {}) {
  const sourceFile = basename(meta.sourceFile ?? 'pi.jsonl')
  let sessionId = meta.sessionId ?? sourceFile.replace(/\.jsonl$/, '')
  let currentModel = meta.initialModel ?? null
  let prevAt = null
  const samplesBySession = meta.piSamplesBySession ?? null
  const results = []
  let seq = 0

  for (const line of lines) {
    if (!line || typeof line !== 'object') {
      continue
    }
    if (line.type === 'session' && typeof line.id === 'string' && line.id) {
      sessionId = line.id
      continue
    }
    if (line.type === 'model_change' && typeof line.modelId === 'string' && line.modelId) {
      currentModel = line.modelId
      continue
    }

    const at = parseTimestampMs(line.timestamp)
    const message = line.message && typeof line.message === 'object' ? line.message : null
    const role = message?.role

    if (role === 'user' || role === 'toolResult') {
      if (at !== null) {
        prevAt = at
      }
      continue
    }

    if (role !== 'assistant' || !message?.usage || typeof message.usage !== 'object') {
      continue
    }

    const usage = message.usage
    const input = asNonNegativeNumber(usage.input)
    const cacheRead = asNonNegativeNumber(usage.cacheRead)
    const cacheWrite = asNonNegativeNumber(usage.cacheWrite)
    const output = asNonNegativeNumber(usage.output)
    const reasoning = asNonNegativeNumber(usage.reasoning)
    const endedAt = at ?? parseTimestampMs(message.timestamp) ?? meta.fallbackMtimeMs ?? Date.now()
    const stepMs = prevAt !== null && endedAt >= prevAt ? endedAt - prevAt : null

    // 空回合或中止结算的 token 为 0；推进游标且不记录回合。
    if (input + cacheRead + cacheWrite + output === 0) {
      prevAt = endedAt
      continue
    }

    const model =
      typeof message.model === 'string' && message.model
        ? message.model
        : currentModel
    if (model) {
      currentModel = model
    }

    const reportedCost =
      usage.cost && typeof usage.cost === 'object'
        ? optionalNonNegativeNumber(usage.cost.total)
        : null
    const { costUsd, costEstimated } = finalizeTurnCost(
      model,
      { inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output },
      reportedCost
    )

    // 按会话和最近时间戳匹配 Pi 状态栏样本（精确首字延迟和纯解码窗口）。
    let matchedSample = null
    const sessionSamples = samplesBySession?.get(sessionId)
    if (sessionSamples && sessionSamples.length > 0) {
      let bestDiff = 5000
      for (const sample of sessionSamples) {
        if (sample.t !== null) {
          const diff = Math.abs(sample.t - endedAt)
          if (diff <= bestDiff) {
            bestDiff = diff
            matchedSample = sample
          }
        }
      }
      if (!matchedSample && seq === 0 && sessionSamples.length === 1) {
        matchedSample = sessionSamples[0]
      }
    }

    const ttftMs = matchedSample ? optionalNonNegativeNumber(matchedSample.ttftMs) : null
    const decodeMs = matchedSample ? optionalNonNegativeNumber(matchedSample.decodeMs) : null
    const sampleOut = matchedSample && matchedSample.out > 0 ? matchedSample.out : output
    const tps =
      decodeMs !== null && decodeMs >= MIN_SAMPLE_MS
        ? computeDecodeTps(sampleOut, decodeMs)
        : computeDecodeTps(output, stepMs)

    seq += 1
    results.push({
      id: `pi:${sessionId}:${line.id ?? `${endedAt}-${seq}`}`,
      provider: 'pi',
      sessionId,
      model,
      tokensPerSecond: tps,
      ttftMs,
      decodeMs,
      durationMs: ttftMs !== null && decodeMs !== null ? ttftMs + decodeMs : stepMs,
      hitPct: computeHitRate(input, cacheRead, cacheWrite),
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
      costUsd,
      costEstimated,
      endedAt,
      sourceFile
    })
    prevAt = endedAt
  }
  return results
}

function readPiStatuslineSamples(home, maxTailBytes) {
  const samplesPath = join(home, '.pi', 'agent', 'statusline-samples.jsonl')
  if (!existsSync(samplesPath)) {
    return new Map()
  }
  const { lines } = readBoundedTailJsonl(samplesPath, maxTailBytes)
  const bySession = new Map()
  for (const row of lines) {
    if (typeof row.session !== 'string' || !row.session) {
      continue
    }
    let list = bySession.get(row.session)
    if (!list) {
      list = []
      bySession.set(row.session, list)
    }
    list.push({
      t: parseTimestampMs(row.t),
      ttftMs: asNonNegativeNumber(row.ttftMs),
      decodeMs: asNonNegativeNumber(row.decodeMs),
      out: asNonNegativeNumber(row.out)
    })
  }
  return bySession
}

/* ────────────────────────────── Grok ────────────────────────────── */

function grokFreshInput(entry) {
  const prompt = asNonNegativeNumber(entry?.inputTokens)
  const cacheRead = asNonNegativeNumber(entry?.cachedReadTokens)
  const cacheWrite = asNonNegativeNumber(entry?.cacheCreationTokens)
  return Math.max(0, prompt - cacheRead - cacheWrite)
}

export function parseGrokSession(eventLines, ledgerRaw, meta = {}) {
  const sessionId = meta.sessionId ?? 'grok'
  const sourceFile = meta.sourceFile ?? `${sessionId}/events.jsonl`

  const ledgerByTurn = new Map()
  let sessionModel = null
  if (ledgerRaw && typeof ledgerRaw === 'object') {
    if (typeof ledgerRaw.session?.model === 'string') {
      sessionModel = ledgerRaw.session.model
    }
    if (Array.isArray(ledgerRaw.turns)) {
      for (const entry of ledgerRaw.turns) {
        const turnNumber = optionalNonNegativeNumber(entry?.turnNumber)
        if (turnNumber === null) {
          continue
        }
        const ticks = asNonNegativeNumber(entry.costUsdTicks)
        ledgerByTurn.set(turnNumber, {
          endedAt: parseTimestampMs(entry.endedAt),
          model: typeof entry.model === 'string' && entry.model ? entry.model : sessionModel,
          inputTokens: grokFreshInput(entry),
          cacheReadTokens: asNonNegativeNumber(entry.cachedReadTokens),
          cacheWriteTokens: asNonNegativeNumber(entry.cacheCreationTokens),
          outputTokens: asNonNegativeNumber(entry.outputTokens),
          reasoningTokens: asNonNegativeNumber(entry.reasoningTokens),
          reportedCostUsd: ticks > 0 ? ticks / 1e10 : null
        })
      }
    }
  }

  const turns = new Map()
  const order = []
  let openKey = null
  let phase = null
  let phaseStartedAt = null
  let lastEventAt = 0

  function closePhase(turn, at) {
    if (turn && phase !== null && phaseStartedAt !== null && at > phaseStartedAt) {
      if (phase === 'streaming_reasoning') {
        turn.think.push([phaseStartedAt, at])
      } else if (phase === 'streaming_text') {
        turn.out.push([phaseStartedAt, at])
      } else if (phase === 'tool_execution') {
        turn.tool.push([phaseStartedAt, at])
      }
    }
    phase = null
    phaseStartedAt = null
  }

  for (const line of eventLines) {
    if (!line || typeof line !== 'object') {
      continue
    }
    const type = typeof line.type === 'string' ? line.type : ''
    const at = parseTimestampMs(line.ts)
    if (at === null) {
      continue
    }
    if (at > lastEventAt) {
      lastEventAt = at
    }
    if (typeof line.model === 'string' && line.model) {
      sessionModel = line.model
    }

    if (type === 'turn_started') {
      if (openKey !== null) {
        const prev = turns.get(openKey)
        if (prev) {
          closePhase(prev, at)
          prev.endedAt = at
        }
      }
      const turnNumber = optionalNonNegativeNumber(line.turn_number)
      const key = turnNumber !== null ? `n${turnNumber}` : `t${order.length + 1}`
      if (!turns.has(key)) {
        turns.set(key, {
          key,
          turnNumber,
          startedAt: at,
          endedAt: null,
          think: [],
          out: [],
          tool: []
        })
        order.push(key)
      }
      openKey = key
      continue
    }

    const turn = openKey !== null ? turns.get(openKey) : null
    if (!turn) {
      continue
    }
    if (type === 'phase_changed') {
      const nextPhase = typeof line.phase === 'string' ? line.phase : null
      if (nextPhase !== phase) {
        closePhase(turn, at)
        phase = nextPhase
        phaseStartedAt = at
      }
    } else if (type === 'turn_ended') {
      closePhase(turn, at)
      turn.endedAt = at
      openKey = null
    }
  }

  const results = []
  for (const key of order) {
    const turn = turns.get(key)
    if (!turn || turn.turnNumber === null) {
      continue
    }
    // Grok ledger 从 1 开始编号，而 events.jsonl 从 0 开始编号。
    const ledger = ledgerByTurn.get(turn.turnNumber + 1)
    if (!ledger) {
      continue
    }
    if (ledger.endedAt !== null && turn.endedAt !== null && Math.abs(ledger.endedAt - turn.endedAt) > 5000) {
      continue
    }
    const endedAt = turn.endedAt ?? ledger.endedAt ?? lastEventAt ?? meta.fallbackMtimeMs ?? Date.now()
    const span = endedAt >= turn.startedAt ? endedAt - turn.startedAt : null
    const thinkMs = unionMs(turn.think)
    const outMs = unionMs(turn.out)
    const toolMs = unionMs(turn.tool)
    const decodeMs = thinkMs + outMs
    const untimedReasoning = ledger.reasoningTokens > 0 && thinkMs < MIN_SAMPLE_MS
    const ttftMs = span !== null ? Math.max(0, span - decodeMs - toolMs) : null
    const tps = !untimedReasoning ? computeDecodeTps(ledger.outputTokens, decodeMs) : null
    const model = ledger.model ?? sessionModel ?? 'grok'
    const { costUsd, costEstimated } = finalizeTurnCost(model, ledger, ledger.reportedCostUsd)

    results.push({
      id: `grok:${sessionId}:${turn.turnNumber}`,
      provider: 'grok',
      sessionId,
      model,
      tokensPerSecond: tps,
      ttftMs,
      decodeMs: decodeMs > 0 ? decodeMs : null,
      durationMs: span,
      hitPct: computeHitRate(ledger.inputTokens, ledger.cacheReadTokens, ledger.cacheWriteTokens),
      inputTokens: ledger.inputTokens,
      outputTokens: ledger.outputTokens,
      cacheReadTokens: ledger.cacheReadTokens,
      cacheWriteTokens: ledger.cacheWriteTokens,
      reasoningTokens: ledger.reasoningTokens,
      costUsd,
      costEstimated,
      endedAt,
      sourceFile
    })
  }
  return results
}

/* ────────────────────────────── DSH ────────────────────────────── */

function dshRecordTime(record, edge) {
  if (!record || typeof record !== 'object') {
    return null
  }
  if (typeof record.time0 === 'number' && Number.isFinite(record.time0)) {
    if (edge === 'first') {
      return record.time0
    }
    const deltas = Array.isArray(record.dt) ? record.dt : []
    let offset = 0
    for (const d of deltas) {
      if (typeof d === 'number' && Number.isFinite(d)) {
        offset += d
      }
    }
    return record.time0 + offset
  }
  return typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : null
}

function readZstdTailText(buf, maxTailBytes) {
  const positions = []
  let idx = 0
  for (;;) {
    idx = buf.indexOf(ZSTD_MAGIC, idx)
    if (idx < 0) {
      break
    }
    positions.push(idx)
    idx += 1
  }
  if (positions.length === 0) {
    return null
  }

  const chunks = []
  let total = 0
  for (let i = positions.length - 1; i >= 0; i -= 1) {
    const end = i + 1 < positions.length ? positions[i + 1] : buf.length
    try {
      const text = zlib.zstdDecompressSync(buf.subarray(positions[i], end)).toString('utf8')
      chunks.unshift(text)
      total += text.length
    } catch {
      continue
    }
    if (total >= maxTailBytes) {
      break
    }
  }
  return total > 0 ? chunks.join('') : null
}

export function parseDshLines(lines, meta = {}) {
  const sessionId = meta.sessionId ?? 'dsh'
  const sourceFile = basename(meta.sourceFile ?? 'session.jsonl')
  const starts = new Map()
  const chunks = new Map()
  const steps = new Map()
  let lastModel = meta.initialModel ?? null

  for (const event of lines) {
    if (!event || typeof event !== 'object') {
      continue
    }
    const type = typeof event.type === 'string' ? event.type : ''
    const time = parseTimestampMs(event.time)
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const seq = typeof event.seq === 'number' ? event.seq : 0

    if (typeof data.model === 'string' && data.model) {
      lastModel = data.model
    }

    const key = `${String(data.turn)}:${String(data.step)}`
    if (type === 'step/start' && time !== null) {
      starts.set(key, { at: time, turn: optionalNonNegativeNumber(data.turn) })
      continue
    }
    if (type === 'assistant/chunk' && time !== null) {
      const slot = chunks.get(key)
      if (!slot) {
        chunks.set(key, { first: time, last: time })
      } else {
        slot.last = Math.max(slot.last, time)
      }
      continue
    }
    if (type === 'assistant/attempt' || type === 'assistant/message') {
      if (Array.isArray(data.stream) && data.stream.length > 0) {
        const first = dshRecordTime(data.stream[0], 'first')
        const last = dshRecordTime(data.stream[data.stream.length - 1], 'last') ?? first
        if (first !== null) {
          const slot = chunks.get(key)
          if (!slot) {
            chunks.set(key, { first, last })
          } else {
            slot.last = Math.max(slot.last, last)
          }
        }
      }
    }
    if (type !== 'assistant/message' || !data.usage || typeof data.usage !== 'object') {
      continue
    }
    const usage = data.usage
    const existing = steps.get(key)
    if (existing && existing.seq > seq) {
      continue
    }
    steps.set(key, {
      key,
      seq,
      model: typeof data.model === 'string' && data.model ? data.model : lastModel,
      inputTokens: asNonNegativeNumber(usage.inputTokens),
      cacheReadTokens: asNonNegativeNumber(usage.cacheReadTokens),
      cacheWriteTokens: asNonNegativeNumber(usage.cacheWriteTokens),
      outputTokens: asNonNegativeNumber(usage.outputTokens),
      reasoningTokens: asNonNegativeNumber(usage.reasoningTokens),
      endedAt: time ?? meta.fallbackMtimeMs ?? Date.now()
    })
  }

  const results = []
  for (const step of steps.values()) {
    const start = starts.get(step.key)
    const chunk = chunks.get(step.key)
    const ttftMs = start && chunk && chunk.first >= start.at ? chunk.first - start.at : null
    const decodeMs = chunk && chunk.last > chunk.first ? chunk.last - chunk.first : null
    const durationMs = start && step.endedAt >= start.at ? step.endedAt - start.at : null
    const tps =
      decodeMs !== null && decodeMs >= MIN_SAMPLE_MS
        ? computeDecodeTps(step.outputTokens, decodeMs)
        : computeDecodeTps(step.outputTokens, durationMs)
    const { costUsd, costEstimated } = finalizeTurnCost(step.model, step, null)
    results.push({
      id: `dsh:${sessionId}:${step.key}`,
      provider: 'dsh',
      sessionId,
      model: step.model,
      tokensPerSecond: tps,
      ttftMs,
      decodeMs,
      durationMs,
      hitPct: computeHitRate(step.inputTokens, step.cacheReadTokens, step.cacheWriteTokens),
      inputTokens: step.inputTokens,
      outputTokens: step.outputTokens,
      cacheReadTokens: step.cacheReadTokens,
      cacheWriteTokens: step.cacheWriteTokens,
      reasoningTokens: step.reasoningTokens,
      costUsd,
      costEstimated,
      endedAt: step.endedAt,
      sourceFile
    })
  }
  return results
}

function readDshFile(filePath, maxTailBytes) {
  if (filePath.endsWith('.zstd')) {
    let fd
    const st = safeStat(filePath)
    if (!st || st.size <= 0 || st.size > MAX_ZSTD_FILE_BYTES) {
      return []
    }
    try {
      fd = openSync(filePath, 'r')
    } catch {
      return []
    }
    let readSize = st.size
    let readOffset = 0
    if (readSize > maxTailBytes) {
      readSize = maxTailBytes
      readOffset = st.size - readSize
    }
    const buf = Buffer.allocUnsafe(readSize)
    let bytesRead = 0
    while (bytesRead < readSize) {
      const n = readSync(fd, buf, bytesRead, readSize - bytesRead, readOffset + bytesRead)
      if (n <= 0) {
        break
      }
      bytesRead += n
    }
    let text
    try {
      text = readZstdTailText(buf.subarray(0, bytesRead), maxTailBytes)
    } catch {
      return []
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // 忽略关闭错误。
        }
      }
    }
    if (!text) {
      return []
    }
    const tailText = text.slice(Math.max(0, text.length - maxTailBytes))
    const lines = []
    for (const raw of tailText.split('\n')) {
      const trimmed = raw.trim()
      if (!trimmed || trimmed[0] !== '{') {
        continue
      }
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          lines.push(parsed)
        }
      } catch {
        // 忽略不完整行。
      }
    }
    return lines
  }
  return readBoundedTailJsonl(filePath, maxTailBytes).lines
}

/* ────────────────────────────── Droid ────────────────────────────── */

function readDroidSettingsFile(jsonlPath) {
  const base = jsonlPath.endsWith('.jsonl') ? jsonlPath.slice(0, -'.jsonl'.length) : jsonlPath
  for (const candidate of [`${base}.settings.json`, `${base}.settings.json.bak`]) {
    if (!existsSync(candidate)) {
      continue
    }
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        return parsed
      }
    } catch {
      // 写入不完整时尝试 .bak 回退。
    }
  }
  return null
}

export function parseDroidSession(lines, settings, meta = {}) {
  const call = settings?.lastCallTokenUsage
  if (!call || typeof call !== 'object') {
    return []
  }
  const inputTokens = asNonNegativeNumber(call.inputTokens)
  const cacheReadTokens = asNonNegativeNumber(call.cacheReadTokens)
  const cacheWriteTokens = asNonNegativeNumber(call.cacheCreationTokens)
  const outputTokens = asNonNegativeNumber(call.outputTokens)
  const reasoningTokens = asNonNegativeNumber(call.thinkingTokens)
  if (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens === 0) {
    return []
  }

  let prevAt = null
  let stepMs = null
  let endedAt = null
  for (const line of lines) {
    if (!line || line.type !== 'message' || !line.message) {
      continue
    }
    const at = parseTimestampMs(line.timestamp)
    if (line.message.role === 'assistant') {
      if (at !== null && prevAt !== null && at >= prevAt) {
        stepMs = at - prevAt
      }
      if (at !== null) {
        endedAt = at
        prevAt = at
      }
    } else if (line.message.role === 'user' && at !== null) {
      prevAt = at
    }
  }

  const sessionId = meta.sessionId ?? basename(meta.sourceFile ?? 'droid', '.jsonl')
  const sourceFile = basename(meta.sourceFile ?? `${sessionId}.jsonl`)
  const model = typeof settings.model === 'string' && settings.model ? settings.model : null
  const finalEndedAt = endedAt ?? meta.fallbackMtimeMs ?? Date.now()
  const usage = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }
  const { costUsd, costEstimated } = finalizeTurnCost(model, usage, null)

  return [
    {
      id: `droid:${sessionId}:${finalEndedAt}`,
      provider: 'droid',
      sessionId,
      model,
      tokensPerSecond: computeDecodeTps(outputTokens, stepMs),
      ttftMs: null,
      decodeMs: null,
      durationMs: stepMs,
      hitPct: computeHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      costUsd,
      costEstimated,
      endedAt: finalEndedAt,
      sourceFile
    }
  ]
}

/* ────────────────────────── Unified Scanner ────────────────────────── */

function cachedParse(cache, key, mtimeMs, size, parseFn) {
  const hit = cache.get(key)
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    return hit.turns
  }
  const turns = parseFn()
  cache.set(key, { mtimeMs, size, turns })
  // 限制缓存大小，避免长期运行的 Worker 积累过期文件条目。
  if (cache.size > 200) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) {
      cache.delete(oldestKey)
    }
  }
  return turns
}

export function createFileScanCache() {
  return new Map()
}

export function defaultLogWatcherRoots(home) {
  return [
    { provider: 'claude', path: ['.claude', 'projects'], maxDepth: 2 },
    { provider: 'codex', path: ['.codex', 'sessions'], maxDepth: 4 },
    { provider: 'codex-archive', path: ['.codex', 'archived_sessions'], maxDepth: 4 },
    { provider: 'pi', path: ['.pi', 'agent', 'sessions'], maxDepth: 2 },
    { provider: 'grok', path: ['.grok', 'sessions'], maxDepth: 3 },
    { provider: 'dsh', path: ['.dsh', 'sessions'], maxDepth: 3 },
    { provider: 'droid', path: ['.factory', 'sessions'], maxDepth: 2 }
  ].map((spec) => ({ ...spec, root: join(home, ...spec.path) }))
}

/**
 * 扫描本地 AI 编码 Agent 中有界的最近修改会话日志集合。
 * 返回按最新在前排序的规范化回合和汇总指标。
 */
export function scanRecentTurns(options = {}) {
  const startedAt = Date.now()
  const home = options.home ?? homedir()
  const maxRecentTurns = Math.max(1, options.maxRecentTurns ?? DEFAULT_MAX_RECENT_TURNS)
  const maxFilesPerProvider = Math.max(1, options.maxFilesPerProvider ?? DEFAULT_MAX_FILES_PER_PROVIDER)
  const maxTailBytes = Math.max(4096, options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES)
  const cache = options.cache ?? createFileScanCache()

  const allTurns = []
  const detectedProviders = new Set()

  // 1. Claude：~/.claude/projects/*/*.jsonl
  const claudeFiles = findRecentFiles(join(home, '.claude', 'projects'), {
    maxDepth: 2,
    maxFiles: maxFilesPerProvider,
    matchFile: (name) => name.endsWith('.jsonl')
  })
  for (const file of claudeFiles) {
    const turns = cachedParse(cache, `claude:${file.path}`, file.mtimeMs, file.size, () => {
      const { lines } = readBoundedTailJsonl(file.path, maxTailBytes)
      return parseClaudeLines(lines, {
        sessionId: basename(file.path, '.jsonl'),
        sourceFile: file.path,
        fallbackMtimeMs: file.mtimeMs
      })
    })
    if (turns.length > 0) {
      detectedProviders.add('claude')
      allTurns.push(...turns)
    }
  }

  // 2. Codex：~/.codex/sessions/**/*.jsonl 和 archived_sessions
  const codexCandidates = [
    ...findRecentFiles(join(home, '.codex', 'sessions'), {
      maxDepth: 4,
      maxFiles: maxFilesPerProvider,
      matchFile: (name) => name.endsWith('.jsonl')
    }),
    ...findRecentFiles(join(home, '.codex', 'archived_sessions'), {
      maxDepth: 4,
      maxFiles: Math.max(2, Math.floor(maxFilesPerProvider / 2)),
      matchFile: (name) => name.endsWith('.jsonl')
    })
  ]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFilesPerProvider)
  for (const file of codexCandidates) {
    const turns = cachedParse(cache, `codex:${file.path}`, file.mtimeMs, file.size, () => {
      const initialModel = readCodexInitialModel(file.path)
      const { lines } = readBoundedTailJsonl(file.path, maxTailBytes)
      return parseCodexLines(lines, {
        sessionId: basename(file.path, '.jsonl'),
        sourceFile: file.path,
        initialModel,
        fallbackMtimeMs: file.mtimeMs
      })
    })
    if (turns.length > 0) {
      detectedProviders.add('codex')
      allTurns.push(...turns)
    }
  }

  // 3. Pi：~/.pi/agent/sessions/*/*.jsonl（含 statusline-samples.jsonl）
  const piFiles = findRecentFiles(join(home, '.pi', 'agent', 'sessions'), {
    maxDepth: 2,
    maxFiles: maxFilesPerProvider,
    matchFile: (name) => name.endsWith('.jsonl')
  })
  if (piFiles.length > 0) {
    const samplesStat = safeStat(join(home, '.pi', 'agent', 'statusline-samples.jsonl'))
    const samplesStamp = samplesStat ? `${samplesStat.mtimeMs}:${samplesStat.size}` : 'none'
    let piSamples = null
    for (const file of piFiles) {
      const turns = cachedParse(
        cache,
        `pi:${file.path}:${samplesStamp}`,
        file.mtimeMs,
        file.size,
        () => {
          if (piSamples === null) {
            piSamples = readPiStatuslineSamples(home, maxTailBytes)
          }
          const header = readFirstJsonLine(file.path)
          const { lines } = readBoundedTailJsonl(file.path, maxTailBytes)
          return parsePiLines(lines, {
            sessionId: typeof header?.id === 'string' ? header.id : basename(file.path, '.jsonl'),
            sourceFile: file.path,
            piSamplesBySession: piSamples,
            fallbackMtimeMs: file.mtimeMs
          })
        }
      )
      if (turns.length > 0) {
        detectedProviders.add('pi')
        allTurns.push(...turns)
      }
    }
  }

  // 4. Grok：~/.grok/sessions/<cwd>/<sid>/events.jsonl 和 usage.json
  const grokFiles = findRecentFiles(join(home, '.grok', 'sessions'), {
    maxDepth: 3,
    maxFiles: maxFilesPerProvider,
    matchFile: (name) => name === 'events.jsonl'
  })
  for (const file of grokFiles) {
    const dir = dirname(file.path)
    const ledgerPath = join(dir, 'usage.json')
    const ledgerStat = safeStat(ledgerPath)
    const combinedMtime = Math.max(file.mtimeMs, ledgerStat?.mtimeMs ?? 0)
    const combinedSize = file.size + (ledgerStat?.size ?? 0)
    const turns = cachedParse(cache, `grok:${dir}`, combinedMtime, combinedSize, () => {
      const { lines } = readBoundedTailJsonl(file.path, maxTailBytes)
      let ledger = null
      if (ledgerStat) {
        try {
          ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
        } catch {
          ledger = null
        }
      }
      return parseGrokSession(lines, ledger, {
        sessionId: basename(dir),
        sourceFile: `${basename(dir)}/events.jsonl`,
        fallbackMtimeMs: combinedMtime
      })
    })
    if (turns.length > 0) {
      detectedProviders.add('grok')
      allTurns.push(...turns)
    }
  }

  // 5. DSH：~/.dsh/sessions/*/<sid>/session.v<N>.jsonl(.zstd)
  const dshFiles = findRecentFiles(join(home, '.dsh', 'sessions'), {
    maxDepth: 3,
    maxFiles: maxFilesPerProvider,
    matchFile: (name) => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(name)
  })
  for (const file of dshFiles) {
    const sessionId = basename(dirname(file.path))
    const turns = cachedParse(cache, `dsh:${file.path}`, file.mtimeMs, file.size, () => {
      const lines = readDshFile(file.path, Math.min(maxTailBytes, DSH_MAX_TAIL_BYTES))
      return parseDshLines(lines, {
        sessionId,
        sourceFile: file.path,
        fallbackMtimeMs: file.mtimeMs
      })
    })
    if (turns.length > 0) {
      detectedProviders.add('dsh')
      allTurns.push(...turns)
    }
  }

  // 6. Droid：~/.factory/sessions/*/*.jsonl 和 <sid>.settings.json
  const droidFiles = findRecentFiles(join(home, '.factory', 'sessions'), {
    maxDepth: 2,
    maxFiles: maxFilesPerProvider,
    matchFile: (name) => name.endsWith('.jsonl')
  })
  for (const file of droidFiles) {
    const base = file.path.slice(0, -'.jsonl'.length)
    const settingsStat = safeStat(`${base}.settings.json`)
    const combinedMtime = Math.max(file.mtimeMs, settingsStat?.mtimeMs ?? 0)
    const combinedSize = file.size + (settingsStat?.size ?? 0)
    const turns = cachedParse(cache, `droid:${file.path}`, combinedMtime, combinedSize, () => {
      const { lines } = readBoundedTailJsonl(file.path, maxTailBytes)
      const settings = readDroidSettingsFile(file.path)
      return parseDroidSession(lines, settings, {
        sessionId: basename(file.path, '.jsonl'),
        sourceFile: file.path,
        fallbackMtimeMs: combinedMtime
      })
    })
    if (turns.length > 0) {
      detectedProviders.add('droid')
      allTurns.push(...turns)
    }
  }

  // 按稳定回合 ID 去重并按最新在前排序。
  const deduped = new Map()
  for (const turn of allTurns) {
    const existing = deduped.get(turn.id)
    if (!existing || turn.endedAt >= existing.endedAt) {
      deduped.set(turn.id, turn)
    }
  }
  const sorted = [...deduped.values()]
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, maxRecentTurns)

  const speedValues = sorted
    .map((t) => t.tokensPerSecond)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
  const hitValues = sorted
    .map((t) => t.hitPct)
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
  const totalCostUsd = sorted.reduce(
    (sum, t) => sum + (typeof t.costUsd === 'number' && Number.isFinite(t.costUsd) ? t.costUsd : 0),
    0
  )

  return {
    turns: sorted,
    summary: {
      latestTurn: sorted[0] ?? null,
      activeProviders: [...detectedProviders].sort(),
      totalTurns: sorted.length,
      avgTps: speedValues.length > 0
        ? speedValues.reduce((a, b) => a + b, 0) / speedValues.length
        : null,
      avgHitPct: hitValues.length > 0
        ? hitValues.reduce((a, b) => a + b, 0) / hitValues.length
        : null,
      totalCostUsd: totalCostUsd > 0 ? totalCostUsd : null,
      scannedAt: Date.now(),
      scanDurationMs: Math.max(0, Date.now() - startedAt)
    }
  }
}
