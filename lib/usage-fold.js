/**
 * Pure, dependency-free usage fold for dsh-token-stats.
 *
 * One fold state belongs to one session. It replays session events into
 * per-UTC-hour, per-provider/model token buckets and keeps the "last usage
 * sample" so a later sample for the same (turn, step) REPLACES the earlier one
 * (matching @deepseek-ai/dsh-token-meter's tokenUsage projection).
 *
 * Granularity rollups (hour/day/week/month) are pure functions over the merged
 * bucket map. Timezone conversion is done with Intl so day/week/month
 * boundaries follow the configured IANA timezone.
 *
 * @module dsh-token-stats/lib/usage-fold
 */

export const BUCKET_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
]

/** Empty token bucket (calls is a count carried in the same row). */
export function zeroBuckets() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    calls: 0,
  }
}

/** Normalize one provider usage sample; invalid entries become zeros. */
export function bucketsOf(usage) {
  const buckets = zeroBuckets()
  if (usage === null || typeof usage !== 'object') return buckets
  const read = (key) => {
    const value = usage[key]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : 0
  }
  buckets.inputTokens = read('inputTokens')
  buckets.outputTokens = read('outputTokens')
  buckets.cacheReadTokens = read('cacheReadTokens')
  buckets.cacheWriteTokens = read('cacheWriteTokens')
  buckets.calls = read('calls')
  return buckets
}

export function addBuckets(target, source) {
  target.inputTokens += source.inputTokens
  target.outputTokens += source.outputTokens
  target.cacheReadTokens += source.cacheReadTokens
  target.cacheWriteTokens += source.cacheWriteTokens
  target.calls += source.calls
  return target
}

export function subtractBuckets(target, source) {
  target.inputTokens -= source.inputTokens
  target.outputTokens -= source.outputTokens
  target.cacheReadTokens -= source.cacheReadTokens
  target.cacheWriteTokens -= source.cacheWriteTokens
  target.calls -= source.calls
  return target
}

export function cloneBuckets(source) {
  return addBuckets(zeroBuckets(), source)
}

/** Total billed token count; reasoning tokens are NOT added again. */
export function totalTokens(buckets) {
  return buckets.inputTokens
    + buckets.outputTokens
    + buckets.cacheReadTokens
    + buckets.cacheWriteTokens
}

/** Prompt-side cache hit rate (0-100, one decimal) or null with no prompt tokens. */
export function cacheHitRate(buckets) {
  const prompt = buckets.inputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens
  if (prompt <= 0) return null
  return Math.round((buckets.cacheReadTokens / prompt) * 1000) / 10
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

function usageSampleOf(event) {
  if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage') {
    return {
      key: `${String(event.data.turn)}:${String(event.data.step)}`,
      usage: event.data.chunk.usage,
    }
  }
  if (event.type === 'assistant/message' && event.data?.usage !== undefined) {
    return {
      key: `${String(event.data.turn)}:${String(event.data.step)}`,
      usage: event.data.usage,
    }
  }
  return undefined
}

function isUsableUsage(usage) {
  if (usage === null || typeof usage !== 'object') return false
  const input = usage.inputTokens
  const output = usage.outputTokens
  return typeof input === 'number' && Number.isFinite(input) && input >= 0
    && typeof output === 'number' && Number.isFinite(output) && output >= 0
}

function sourceModelOf(event) {
  const source = event.data?.message?.source
  if (source === null || typeof source !== 'object') return undefined
  if (typeof source.model !== 'string' || source.model.length === 0) return undefined
  const provider = typeof source.provider === 'string' && source.provider.length > 0
    ? source.provider
    : 'unknown'
  return `${provider}/${source.model}`
}

function headerModelOf(event) {
  const config = event.data?.header?.config
  if (config === null || typeof config !== 'object') return undefined
  if (typeof config.model !== 'string' || config.model.length === 0) return undefined
  const provider = typeof config.provider === 'string' && config.provider.length > 0
    ? config.provider
    : 'unknown'
  return `${provider}/${config.model}`
}

function eventModel(event) {
  if (event.type === 'assistant/message') {
    return sourceModelOf(event) ?? headerModelOf(event)
  }
  if (event.type === 'request/header') return headerModelOf(event)
  return undefined
}

function hourOf(time) {
  return Math.floor(time / HOUR_MS) * HOUR_MS
}

function hourEntry(byHour, hour) {
  let entry = byHour.get(hour)
  if (entry === undefined) {
    entry = new Map()
    byHour.set(hour, entry)
  }
  return entry
}

function addSample(byHour, hour, modelKey, buckets) {
  const entry = hourEntry(byHour, hour)
  let target = entry.get(modelKey)
  if (target === undefined) {
    target = zeroBuckets()
    entry.set(modelKey, target)
  }
  addBuckets(target, buckets)
}

function removeSample(byHour, hour, modelKey, buckets) {
  const entry = byHour.get(hour)
  if (entry === undefined) return
  const target = entry.get(modelKey)
  if (target === undefined) return
  subtractBuckets(target, buckets)
  if (target.calls === 0 && totalTokens(target) === 0) {
    entry.delete(modelKey)
  }
  if (entry.size === 0) byHour.delete(hour)
}

/** Create an empty per-session fold state. */
export function createFoldState() {
  return {
    kind: 'live',
    consumed: 0,
    revision: undefined,
    currentModel: null,
    lastUsage: null,
    byHour: new Map(),
  }
}

function assertFiniteTime(time) {
  return typeof time === 'number' && Number.isFinite(time) && time >= 0
}

function foldOne(state, event) {
  if (event.type === 'request/header') {
    const model = eventModel(event)
    if (model !== undefined) state.currentModel = model
  }
  if (event.type === 'assistant/message') {
    const sourceModel = sourceModelOf(event)
    if (sourceModel !== undefined) state.currentModel = sourceModel
  }

  const sample = usageSampleOf(event)
  if (sample === undefined || !isUsableUsage(sample.usage)) return
  if (!assertFiniteTime(event.time)) return
  const buckets = bucketsOf(sample.usage)
  buckets.calls = 1
  const modelKey = eventModel(event) ?? state.currentModel ?? 'unknown/unknown'
  const hour = hourOf(event.time)

  if (state.lastUsage !== null && state.lastUsage.key === sample.key) {
    removeSample(state.byHour, state.lastUsage.hour, state.lastUsage.modelKey, state.lastUsage.buckets)
  }
  addSample(state.byHour, hour, modelKey, buckets)
  state.lastUsage = { key: sample.key, hour, modelKey, buckets }
}

/**
 * Fold events that should start exactly at state.consumed.
 * Duplicate events (seq < consumed) are skipped; a gap throws so callers can
 * refold the session from scratch.
 */
export function foldNewEvents(state, events) {
  for (const event of events) {
    const seq = event.seq
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`token-stats: event has invalid seq ${String(seq)}`)
    }
    if (seq < state.consumed) continue
    if (seq !== state.consumed) {
      throw new Error(
        `token-stats: event seq gap for session (expected ${state.consumed}, got ${seq})`,
      )
    }
    foldOne(state, event)
    state.consumed = seq + 1
  }
  return state
}

/** Fold a complete log from scratch (discards prior state content). */
export function foldAll(state, events) {
  state.consumed = 0
  state.revision = undefined
  state.currentModel = null
  state.lastUsage = null
  state.byHour = new Map()
  foldNewEvents(state, events)
  return state
}

function serializeByHour(byHour) {
  const out = {}
  for (const [hour, models] of byHour) {
    const row = {}
    for (const [model, buckets] of models) row[model] = buckets
    out[String(hour)] = row
  }
  return out
}

function deserializeByHour(raw) {
  const byHour = new Map()
  if (raw === null || typeof raw !== 'object') return byHour
  for (const [hourText, models] of Object.entries(raw)) {
    const hour = Number(hourText)
    if (!Number.isSafeInteger(hour) || hour < 0 || models === null || typeof models !== 'object') {
      continue
    }
    const entry = new Map()
    for (const [model, buckets] of Object.entries(models)) {
      if (typeof model !== 'string' || buckets === null || typeof buckets !== 'object') continue
      entry.set(model, bucketsOf(buckets))
    }
    if (entry.size > 0) byHour.set(hour, entry)
  }
  return byHour
}

export function serializeFoldState(state) {
  return {
    kind: state.kind,
    consumed: state.consumed,
    revision: state.revision,
    currentModel: state.currentModel,
    lastUsage: state.lastUsage === null
      ? null
      : {
        key: state.lastUsage.key,
        hour: state.lastUsage.hour,
        modelKey: state.lastUsage.modelKey,
        buckets: cloneBuckets(state.lastUsage.buckets),
      },
    byHour: serializeByHour(state.byHour),
  }
}

export function deserializeFoldState(raw) {
  const state = createFoldState()
  if (raw === null || typeof raw !== 'object') return state
  if (raw.kind === 'live' || raw.kind === 'persisted') state.kind = raw.kind
  if (Number.isSafeInteger(raw.consumed) && raw.consumed >= 0) state.consumed = raw.consumed
  if (typeof raw.revision === 'string') state.revision = raw.revision
  if (typeof raw.currentModel === 'string') state.currentModel = raw.currentModel
  if (raw.lastUsage !== null && typeof raw.lastUsage === 'object') {
    state.lastUsage = {
      key: String(raw.lastUsage.key ?? ''),
      hour: Number(raw.lastUsage.hour) || 0,
      modelKey: String(raw.lastUsage.modelKey ?? 'unknown/unknown'),
      buckets: bucketsOf(raw.lastUsage.buckets),
    }
  }
  state.byHour = deserializeByHour(raw.byHour)
  return state
}

/** Merge session states into one mutable hour→model bucket map. */
export function mergeFoldStates(states) {
  const global = new Map()
  for (const state of states) {
    for (const [hour, models] of state.byHour) {
      const target = hourEntry(global, hour)
      for (const [model, buckets] of models) {
        let row = target.get(model)
        if (row === undefined) {
          row = zeroBuckets()
          target.set(model, row)
        }
        addBuckets(row, buckets)
      }
    }
  }
  return global
}

// ---------------------------------------------------------------------------
// Timezone helpers
// ---------------------------------------------------------------------------

const WEEKDAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }

function dateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const read = {}
  for (const part of parts) {
    if (part.type !== 'literal') read[part.type] = part.value
  }
  return {
    year: Number(read.year),
    month: Number(read.month),
    day: Number(read.day),
    hour: Number(read.hour),
  }
}

function weekday(date, timeZone) {
  const text = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date)
  const key = text.slice(0, 3).toLowerCase()
  return WEEKDAYS[key] ?? 0
}

function localKeyParts(date, timeZone) {
  const p = dateParts(date, timeZone)
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    weekday: weekday(date, timeZone),
  }
}

function pseudoUtcDay(year, month, day) {
  return Date.UTC(year, month - 1, day)
}

/** Local date key YYYY-MM-DD, without weekday arithmetic. */
function dayKey(date, timeZone) {
  const p = dateParts(date, timeZone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/** Week key is the Monday (or Sunday) that starts the local week. */
function weekKey(date, timeZone, weekStart) {
  const p = localKeyParts(date, timeZone)
  const startUtcDay = pseudoUtcDay(p.year, p.month, p.day)
  const back = weekStart === 'sunday' ? p.weekday : (p.weekday + 6) % 7
  const monday = new Date(startUtcDay - back * DAY_MS)
  return `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, '0')}-${String(monday.getUTCDate()).padStart(2, '0')}`
}

function monthKey(date, timeZone) {
  const p = dateParts(date, timeZone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}`
}

function hourKey(date, timeZone) {
  const p = dateParts(date, timeZone)
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${String(p.hour).padStart(2, '0')}`
}

function keyFor(hourMs, granularity, timeZone, weekStart) {
  const date = new Date(hourMs)
  if (granularity === 'hour') return hourKey(date, timeZone)
  if (granularity === 'day') return dayKey(date, timeZone)
  if (granularity === 'week') return weekKey(date, timeZone, weekStart)
  return monthKey(date, timeZone)
}

function labelFor(granularity, key) {
  if (granularity === 'hour') {
    const [date, hour] = key.split(' ')
    return `${date.slice(5)} ${hour}:00`
  }
  if (granularity === 'month') return key
  return key.slice(5)
}

function metricOf(bucket, metric) {
  if (metric === 'calls') return bucket.calls
  if (metric === 'cacheHitRate') return cacheHitRate(bucket) ?? 0
  if (metric in bucket) return bucket[metric]
  return totalTokens(bucket)
}

function bucketValue(bucket, metric) {
  return metricOf(bucket, metric)
}

/**
 * Roll merged buckets up to a line-chart series.
 *
 * `fromMs`/`toMs` are inclusive; points outside the range are discarded.
 * Missing buckets inside the range are emitted as zeros so the client can draw
 * a continuous line.
 */
export function buildSeries(globalByHour, options) {
  const {
    granularity = 'day',
    timeZone = 'UTC',
    weekStart = 'monday',
    fromMs = 0,
    toMs = Date.now(),
    metric = 'totalTokens',
    nowMs = Date.now(),
  } = options

  const fromHour = Math.floor(fromMs / HOUR_MS) * HOUR_MS
  const toHour = Math.floor(toMs / HOUR_MS) * HOUR_MS
  if (toHour < fromHour) return { granularity, timeZone, points: [] }

  const values = new Map()
  const hourCount = Math.round((toHour - fromHour) / HOUR_MS) + 1
  if (hourCount > 100_000) {
    throw new Error(`token-stats: requested range is too large (${hourCount} hours)`)
  }

  for (let hour = fromHour; hour <= toHour; hour += HOUR_MS) {
    const key = keyFor(hour, granularity, timeZone, weekStart)
    let bucket = values.get(key)
    if (bucket === undefined) {
      bucket = zeroBuckets()
      values.set(key, bucket)
    }
    const models = globalByHour.get(hour)
    if (models !== undefined) {
      for (const row of models.values()) addBuckets(bucket, row)
    }
  }

  const currentKey = keyFor(Math.floor(nowMs / HOUR_MS) * HOUR_MS, granularity, timeZone, weekStart)
  return {
    granularity,
    timeZone,
    points: [...values.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, bucket]) => ({
      key,
      label: labelFor(granularity, key),
      partial: key === currentKey,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      totalTokens: totalTokens(bucket),
      calls: bucket.calls,
      cacheHitRate: cacheHitRate(bucket),
      value: bucketValue(bucket, metric),
    })),
  }
}

/**
 * Merge buckets in a range into a single totals object.
 */
export function summarizeRange(globalByHour, options) {
  const {
    timeZone = 'UTC',
    fromMs = 0,
    toMs = Date.now(),
    nowMs = Date.now(),
  } = options
  const fromHour = Math.floor(fromMs / HOUR_MS) * HOUR_MS
  const toHour = Math.floor(toMs / HOUR_MS) * HOUR_MS
  const totals = zeroBuckets()
  let firstBucketMs = null
  let lastBucketMs = null
  const days = new Set()

  for (const [hour, models] of globalByHour) {
    if (hour < fromHour || hour > toHour) continue
    if (firstBucketMs === null || hour < firstBucketMs) firstBucketMs = hour
    if (lastBucketMs === null || hour > lastBucketMs) lastBucketMs = hour
    days.add(dayKey(hour, timeZone))
    for (const row of models.values()) addBuckets(totals, row)
  }
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    totalTokens: totalTokens(totals),
    calls: totals.calls,
    cacheHitRate: cacheHitRate(totals),
    activeDays: days.size,
    firstBucketMs,
    lastBucketMs,
    generatedAt: nowMs,
  }
}

/**
 * Group buckets in a range by model or provider.
 */
export function buildBreakdown(globalByHour, options) {
  const {
    groupBy = 'model',
    fromMs = 0,
    toMs = Date.now(),
    limit = 50,
  } = options
  const fromHour = Math.floor(fromMs / HOUR_MS) * HOUR_MS
  const toHour = Math.floor(toMs / HOUR_MS) * HOUR_MS
  const groups = new Map()

  for (const [hour, models] of globalByHour) {
    if (hour < fromHour || hour > toHour) continue
    for (const [modelKey, row] of models) {
      const key = groupBy === 'provider' ? modelKey.split('/')[0] ?? modelKey : modelKey
      let group = groups.get(key)
      if (group === undefined) {
        group = zeroBuckets()
        groups.set(key, group)
      }
      addBuckets(group, row)
    }
  }

  return [...groups.entries()]
    .map(([key, buckets]) => ({
      key,
      inputTokens: buckets.inputTokens,
      outputTokens: buckets.outputTokens,
      cacheReadTokens: buckets.cacheReadTokens,
      cacheWriteTokens: buckets.cacheWriteTokens,
      totalTokens: totalTokens(buckets),
      calls: buckets.calls,
      cacheHitRate: cacheHitRate(buckets),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, limit)
}

/** Prune hourly buckets older than the retention window. Mutates the state. */
export function pruneFoldState(state, retainDays, nowMs) {
  if (!Number.isFinite(retainDays) || retainDays <= 0) return state
  const cutoff = Math.floor(nowMs / HOUR_MS) * HOUR_MS - retainDays * 24 * HOUR_MS
  for (const hour of state.byHour.keys()) {
    if (hour < cutoff) state.byHour.delete(hour)
  }
  return state
}

export function assertGranularity(granularity) {
  return granularity === 'hour' || granularity === 'day' || granularity === 'week' || granularity === 'month'
}

export function assertMetric(metric) {
  return metric === 'inputTokens'
    || metric === 'outputTokens'
    || metric === 'cacheReadTokens'
    || metric === 'cacheWriteTokens'
    || metric === 'totalTokens'
    || metric === 'calls'
    || metric === 'cacheHitRate'
}
