export const MIN_SAMPLE_MS = 250

export function asNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function optionalNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // 区分 Unix 秒与毫秒。
    return value > 0 && value < 1e11 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

/**
 * 缓存命中率 = cacheRead / (freshInput + cacheRead + cacheWrite) * 100。
 * 提示 token 分母为 0 时返回 null。
 */
export function computeHitRate(input, cacheRead, cacheWrite = 0) {
  const fresh = asNonNegativeNumber(input)
  const read = asNonNegativeNumber(cacheRead)
  const write = asNonNegativeNumber(cacheWrite)
  const total = fresh + read + write
  return total > 0 ? (read / total) * 100 : null
}

/**
 * 解码速度（token/s）。至少需要 MIN_SAMPLE_MS，避免瞬时或缓冲写入导致速度虚高。
 */
export function computeDecodeTps(outputTokens, durationMs) {
  const out = asNonNegativeNumber(outputTokens)
  const ms = optionalNonNegativeNumber(durationMs)
  if (out <= 0 || ms === null || ms < MIN_SAMPLE_MS) {
    return null
  }
  return out / (ms / 1000)
}

/**
 * 合并左闭右开毫秒区间 [start, end] 的持续时长。
 * 避免并行工具调用或流式窗口重叠导致重复计数。
 */
export function unionMs(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) {
    return 0
  }
  const valid = intervals
    .filter(
      (item) =>
        Array.isArray(item) &&
        typeof item[0] === 'number' &&
        typeof item[1] === 'number' &&
        Number.isFinite(item[0]) &&
        Number.isFinite(item[1]) &&
        item[1] > item[0]
    )
    .sort((a, b) => a[0] - b[0])
  if (valid.length === 0) {
    return 0
  }
  let total = 0
  let [start, end] = valid[0]
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i]
    if (nextStart > end) {
      total += end - start
      start = nextStart
      end = nextEnd
    } else if (nextEnd > end) {
      end = nextEnd
    }
  }
  return total + (end - start)
}

/**
 * 用于估算费用的保守 USD 每 100 万 token 价格表；Provider 未记录费用时使用。
 */
const MODEL_PRICING_PER_1M = [
  { match: /claude[-_.]?(?:opus[-_.]?4|4[-_.]?opus|3[-_.]?opus)/i, input: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  { match: /claude[-_.]?(?:sonnet|3[-_.]?7|3[-_.]?5[-_.]?sonnet)/i, input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  { match: /claude[-_.]?haiku/i, input: 0.8, cacheRead: 0.08, cacheWrite: 1.0, output: 4 },
  { match: /\bgpt-5(?:\.\d+)?-mini\b/i, input: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2 },
  { match: /\bgpt-5(?:\.\d+)?-nano\b/i, input: 0.05, cacheRead: 0.005, cacheWrite: 0.05, output: 0.4 },
  { match: /\b(?:gpt-5|gpt-6|codex)\b/i, input: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10 },
  { match: /\bgpt-4\.1-mini\b/i, input: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6 },
  { match: /\bgpt-4\.1\b/i, input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  { match: /\bo3-mini|o4-mini\b/i, input: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 },
  { match: /\bo3\b/i, input: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  { match: /deepseek[-_.]?(?:r1|reasoner)/i, input: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 },
  { match: /deepseek/i, input: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 },
  { match: /grok[-_.]?(?:3|4|code)/i, input: 3, cacheRead: 0.75, cacheWrite: 3, output: 15 },
  { match: /gemini[-_.]?(?:2\.5|3)[-_.]?pro/i, input: 1.25, cacheRead: 0.31, cacheWrite: 1.25, output: 10 },
  { match: /gemini[-_.]?(?:2\.5|3)[-_.]?flash/i, input: 0.3, cacheRead: 0.075, cacheWrite: 0.3, output: 2.5 }
]

export function lookupModelPricing(model) {
  if (typeof model !== 'string' || model.trim().length === 0) {
    return null
  }
  for (const entry of MODEL_PRICING_PER_1M) {
    if (entry.match.test(model)) {
      return entry
    }
  }
  return null
}

/**
 * 根据已知模型价格估算单个回合的 USD 费用。
 * 模型未知或没有计费 token 时返回 null。
 */
export function estimateCostUsd(model, usage) {
  const pricing = lookupModelPricing(model)
  if (!pricing || !usage) {
    return null
  }
  const input = asNonNegativeNumber(usage.inputTokens)
  const cacheRead = asNonNegativeNumber(usage.cacheReadTokens)
  const cacheWrite = asNonNegativeNumber(usage.cacheWriteTokens)
  const output = asNonNegativeNumber(usage.outputTokens)
  if (input + cacheRead + cacheWrite + output === 0) {
    return null
  }
  const cost =
    (input * pricing.input +
      cacheRead * pricing.cacheRead +
      cacheWrite * pricing.cacheWrite +
      output * pricing.output) /
    1_000_000
  return cost > 0 ? cost : null
}

export function formatCompactTokens(value) {
  const n = asNonNegativeNumber(value)
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  }
  if (n >= 10_000) {
    return `${(n / 1000).toFixed(1)}k`
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(2)}k`
  }
  return `${Math.round(n)}`
}

export function formatDurationMs(ms) {
  const v = optionalNonNegativeNumber(ms)
  if (v === null) {
    return '--'
  }
  if (v < 1000) {
    return `${Math.round(v)}ms`
  }
  if (v < 60_000) {
    return `${(v / 1000).toFixed(1)}s`
  }
  const totalSeconds = Math.round(v / 1000)
  const mins = Math.floor(totalSeconds / 60)
  const secs = totalSeconds % 60
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function formatTps(tps) {
  const v = optionalNonNegativeNumber(tps)
  if (v === null) {
    return '--'
  }
  return v >= 100 ? `${Math.round(v)} tok/s` : `${v.toFixed(1)} tok/s`
}

export function formatHitPct(hitPct) {
  const v = optionalNonNegativeNumber(hitPct)
  if (v === null) {
    return '--'
  }
  return `${v >= 99.95 ? 100 : Math.round(v)}%`
}

export function formatCostUsd(costUsd, estimated = false) {
  const v = optionalNonNegativeNumber(costUsd)
  if (v === null || v <= 0) {
    return '--'
  }
  const prefix = estimated ? '~$' : '$'
  if (v >= 1) {
    return `${prefix}${v.toFixed(2)}`
  }
  if (v >= 0.01) {
    return `${prefix}${v.toFixed(3)}`
  }
  return `${prefix}${v.toFixed(4)}`
}

export function formatTimeAgo(epochMs, nowMs = Date.now()) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    return null
  }
  const diffMs = Math.max(0, nowMs - epochMs)
  if (diffMs < 60_000) {
    return '刚刚'
  }
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 60) {
    return `${mins} 分钟前`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return `${hours} 小时前`
  }
  return `${Math.floor(hours / 24)} 天前`
}

function localDateParts(ms, timeZone) {
  const options = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }
  if (timeZone) {
    options.timeZone = timeZone
  }
  const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(new Date(ms))
  const map = {}
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value
    }
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  return {
    year,
    monthStr: map.month,
    dayStr: map.day,
    hhmm: `${map.hour}:${map.minute}`,
    dayIndex: Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
  }
}

export function formatLocalTime(epochMs, nowMs = Date.now(), options = {}) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    return null
  }
  const target = localDateParts(epochMs, options.timeZone)
  const current = localDateParts(nowMs, options.timeZone)
  const dayDelta = target.dayIndex - current.dayIndex
  if (dayDelta === 0) {
    return target.hhmm
  }
  if (dayDelta === 1) {
    return `明天 ${target.hhmm}`
  }
  if (dayDelta === -1) {
    return `昨天 ${target.hhmm}`
  }
  if (target.year === current.year) {
    return `${target.monthStr}/${target.dayStr} ${target.hhmm}`
  }
  return `${target.year}/${target.monthStr}/${target.dayStr} ${target.hhmm}`
}

export function formatStatusBarState(snapshot, nowMs = Date.now(), formatOptions = {}) {
  const latest = snapshot?.summary?.latestTurn ?? snapshot?.turns?.[0] ?? null
  if (!latest) {
    return {
      text: '实时：--',
      tone: 'neutral',
      tooltip: '实时用量状态：未检测到近期本地 Agent 回合。点击刷新。'
    }
  }

  const parts = []
  if (typeof latest.tokensPerSecond === 'number' && Number.isFinite(latest.tokensPerSecond)) {
    const rounded = latest.tokensPerSecond >= 100
      ? Math.round(latest.tokensPerSecond)
      : latest.tokensPerSecond.toFixed(1)
    parts.push(`${rounded} t/s`)
  }
  if (typeof latest.hitPct === 'number' && Number.isFinite(latest.hitPct)) {
    parts.push(`${Math.round(latest.hitPct)}% 命中`)
  }
  if (parts.length === 0) {
    parts.push(`${formatCompactTokens(latest.outputTokens)} 输出`)
  }

  let tone = 'neutral'
  if (typeof latest.hitPct === 'number' && Number.isFinite(latest.hitPct)) {
    if (latest.hitPct < 50) {
      tone = 'danger'
    } else if (latest.hitPct < 85) {
      tone = 'warning'
    } else {
      tone = 'success'
    }
  } else if (typeof latest.tokensPerSecond === 'number') {
    tone = 'accent'
  }

  const updatedMs =
    typeof latest.endedAt === 'number' && Number.isFinite(latest.endedAt)
      ? latest.endedAt
      : typeof snapshot?.summary?.scannedAt === 'number' && Number.isFinite(snapshot.summary.scannedAt)
        ? snapshot.summary.scannedAt
        : null
  const updatedAgo = updatedMs !== null ? formatTimeAgo(updatedMs, nowMs) : null
  const updatedLocal = updatedMs !== null ? formatLocalTime(updatedMs, nowMs, formatOptions) : null
  const updatedSuffix =
    updatedAgo && updatedLocal ? ` · 更新于 ${updatedAgo} · ${updatedLocal}` : updatedAgo ? ` · 更新于 ${updatedAgo}` : ''

  const tooltipLines = [
    `实时用量（${latest.provider}${latest.model ? ` · ${latest.model}` : ''}）${updatedSuffix}`,
    `速度：${formatTps(latest.tokensPerSecond)}${latest.ttftMs != null ? ` · 首字延迟 ${formatDurationMs(latest.ttftMs)}` : latest.durationMs != null ? ` · 耗时 ${formatDurationMs(latest.durationMs)}` : ''}`,
    `缓存命中：${formatHitPct(latest.hitPct)} · 输出 ${formatCompactTokens(latest.outputTokens)} · 输入 ${formatCompactTokens(latest.inputTokens)} · 已缓存 ${formatCompactTokens(latest.cacheReadTokens)}`
  ]
  if (latest.costUsd != null && latest.costUsd > 0) {
    tooltipLines.push(`费用：${formatCostUsd(latest.costUsd, latest.costEstimated)}`)
  }
  tooltipLines.push('点击刷新')

  return {
    text: parts.join(' · '),
    tone,
    tooltip: tooltipLines.join('\n')
  }
}
