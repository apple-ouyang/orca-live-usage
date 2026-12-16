export const MIN_SAMPLE_MS = 250

export function asNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function optionalNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Handle Unix seconds vs milliseconds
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
 * Cache hit rate = cacheRead / (freshInput + cacheRead + cacheWrite) * 100.
 * Returns null when prompt token denominator is 0.
 */
export function computeHitRate(input, cacheRead, cacheWrite = 0) {
  const fresh = asNonNegativeNumber(input)
  const read = asNonNegativeNumber(cacheRead)
  const write = asNonNegativeNumber(cacheWrite)
  const total = fresh + read + write
  return total > 0 ? (read / total) * 100 : null
}

/**
 * Prefill tokens = prompt tokens sent to the model before generation:
 * fresh (uncached) input plus cache-read tokens. Returns null when no prompt
 * tokens were recorded so callers can report "unavailable" instead of 0.
 */
export function computePrefillTokens(inputTokens, cacheReadTokens) {
  const fresh = asNonNegativeNumber(inputTokens)
  const cacheRead = asNonNegativeNumber(cacheReadTokens)
  const total = fresh + cacheRead
  return total > 0 ? total : null
}

/**
 * Decode speed in tokens/sec. Requires at least MIN_SAMPLE_MS to avoid
 * inflated rates from instant/buffered writes.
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
 * Union duration of half-open [start, end] millisecond intervals.
 * Prevents double-counting overlapping parallel tool calls or streams.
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
 * Conservative USD per-1M-token pricing table for cost estimation when a
 * provider does not log its own cost figure.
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
 * Estimates USD cost for one turn from known model pricing.
 * Returns null if the model is unknown or no tokens were billed.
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
    return 'just now'
  }
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 60) {
    return `${mins}m ago`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return `${hours}h ago`
  }
  return `${Math.floor(hours / 24)}d ago`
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
    return `Tomorrow ${target.hhmm}`
  }
  if (dayDelta === -1) {
    return `Yesterday ${target.hhmm}`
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
      text: 'Live: --',
      tone: 'neutral',
      tooltip: 'Live Usage Status: no recent local agent turns detected. Click to refresh.'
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
    parts.push(`${Math.round(latest.hitPct)}% hit`)
  }
  if (parts.length === 0) {
    parts.push(`${formatCompactTokens(latest.outputTokens)} out`)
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
    updatedAgo && updatedLocal ? ` · Updated ${updatedAgo} · ${updatedLocal}` : updatedAgo ? ` · Updated ${updatedAgo}` : ''

  const tooltipLines = [
    `Live Usage (${latest.provider}${latest.model ? ` · ${latest.model}` : ''})${updatedSuffix}`,
    `Speed: ${formatTps(latest.tokensPerSecond)}${latest.ttftMs != null ? ` · TTFT ${formatDurationMs(latest.ttftMs)}` : latest.durationMs != null ? ` · Dur ${formatDurationMs(latest.durationMs)}` : ''}`,
    `Cache hit: ${formatHitPct(latest.hitPct)} · Out ${formatCompactTokens(latest.outputTokens)} · In ${formatCompactTokens(latest.inputTokens)} · Cached ${formatCompactTokens(latest.cacheReadTokens)}`
  ]
  if (latest.costUsd != null && latest.costUsd > 0) {
    tooltipLines.push(`Cost: ${formatCostUsd(latest.costUsd, latest.costEstimated)}`)
  }
  tooltipLines.push('Click to refresh')

  return {
    text: parts.join(' · '),
    tone,
    tooltip: tooltipLines.join('\n')
  }
}
