/**
 * dsh-token-stats — host half.
 *
 * Cordis plugin for a DeepSeek Harness web profile:
 *  - folds token usage out of the durable session event log;
 *  - backfills historical sessions through ctx.sessionPersistence;
 *  - caches derived per-session folds in an atomic JSON file;
 *  - serves loopback-only JSON endpoints consumed by lib/client.js.
 *
 * The session log is the source of truth. The cache is disposable.
 *
 * @module dsh-token-stats/lib/index
 */

import { homedir } from 'node:os'
import { join, isAbsolute, resolve } from 'node:path'
import { CacheStore } from './cache-store.js'
import {
  assertGranularity,
  assertMetric,
  buildBreakdown,
  buildSeries,
  foldAll,
  foldNewEvents,
  mergeFoldStates,
  summarizeRange,
} from './usage-fold.js'

export const name = 'dsh-token-stats'
export const inject = ['webServer', 'sessions', 'sessionPersistence']

export const API_PATH = '/api/token-stats'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  dataDir: '',
  timezone: 'system',
  weekStart: 'monday',
  retainDays: 365,
})

const GRANULARITY_RANGE_DAYS = {
  hour: 90,
  day: 730,
  week: 1825,
  month: 3650,
}

function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

function systemTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC'
}

function assertTimezone(timezone) {
  if (typeof timezone !== 'string' || timezone.length === 0) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(0)
    return true
  } catch {
    return false
  }
}

/**
 * Validate plugin config. Unknown keys are rejected loudly, matching the
 * harness convention that misconfiguration should not be silently ignored.
 */
export function validateConfig(value) {
  if (value === undefined || value === null) value = {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('dsh-token-stats config must be a plain object')
  }
  for (const key of Object.keys(value)) {
    if (!(key in DEFAULT_CONFIG)) {
      throw new Error(`dsh-token-stats: unknown config key "${key}"`)
    }
  }
  const enabled = value.enabled ?? DEFAULT_CONFIG.enabled
  if (typeof enabled !== 'boolean') throw new Error('dsh-token-stats: config.enabled must be boolean')
  const dataDir = value.dataDir ?? DEFAULT_CONFIG.dataDir
  if (typeof dataDir !== 'string') throw new Error('dsh-token-stats: config.dataDir must be a string')
  const timezone = value.timezone ?? DEFAULT_CONFIG.timezone
  if (timezone !== 'system' && !assertTimezone(timezone)) {
    throw new Error(`dsh-token-stats: invalid config.timezone "${String(timezone)}"`)
  }
  const weekStart = value.weekStart ?? DEFAULT_CONFIG.weekStart
  if (weekStart !== 'monday' && weekStart !== 'sunday') {
    throw new Error('dsh-token-stats: config.weekStart must be "monday" or "sunday"')
  }
  const retainDays = value.retainDays ?? DEFAULT_CONFIG.retainDays
  if (!Number.isFinite(retainDays) || retainDays < 7 || retainDays > 3650) {
    throw new Error('dsh-token-stats: config.retainDays must be a number between 7 and 3650')
  }
  return {
    enabled,
    dataDir,
    timezone,
    weekStart,
    retainDays,
  }
}

export function resolveTimezone(config, requested) {
  const raw = requested ?? config.timezone
  if (raw === 'system') return systemTimezone()
  if (assertTimezone(raw)) return raw
  throw new Error(`dsh-token-stats: invalid timezone "${String(raw)}"`)
}

export function cacheFilePath(config) {
  const base = config.dataDir === ''
    ? join(dshHome(), 'storages', 'dsh-token-stats')
    : isAbsolute(config.dataDir)
      ? config.dataDir
      : resolve(dshHome(), config.dataDir)
  return join(base, 'cache.json')
}

/** Standard schemastery bridge used by plain-JS third-party DSH plugins. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-token-stats',
    validate(value) {
      try {
        return { value: validateConfig(value ?? {}) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': status === 200 ? 'no-cache' : 'no-store',
  })
  res.end(body)
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const normalized = address.toLowerCase()
  if (normalized === '::1') return true
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized
  const octets = ipv4.split('.')
  return octets.length === 4
    && octets[0] === '127'
    && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function hostNameOf(value) {
  if (typeof value !== 'string') return null
  const host = value.trim().toLowerCase()
  if (host.startsWith('[')) {
    const close = host.indexOf(']')
    if (close <= 1) return null
    const suffix = host.slice(close + 1)
    if (suffix !== '' && !/^:\d+$/.test(suffix)) return null
    return host.slice(1, close)
  }
  const firstColon = host.indexOf(':')
  const lastColon = host.lastIndexOf(':')
  if (firstColon !== lastColon) return host
  if (lastColon === -1) return host.replace(/\.$/, '')
  if (!/^\d+$/.test(host.slice(lastColon + 1))) return null
  return host.slice(0, lastColon).replace(/\.$/, '')
}

function isLoopbackHostHeader(req) {
  const host = hostNameOf(req.headers?.host)
  return host === 'localhost' || isLoopbackAddress(host ?? '')
}

function rejectForeignCaller(req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    return true
  }
  if (isLoopbackAddress(req.socket?.remoteAddress) && isLoopbackHostHeader(req)) return false
  sendJson(res, 403, { ok: false, error: 'forbidden' })
  return true
}

function safeNumber(value) {
  if (value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(ctx, message) {
  if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(message)
}

/**
 * Runtime keeps the fold states, the persistence cache, and the one-flight
 * historical sync used by API handlers.
 */
function createRuntime(ctx, config) {
  const cache = new CacheStore({ file: cacheFilePath(config) })
  let disposed = false
  let saveTimer = null
  let syncTail = Promise.resolve()
  let syncRunning = false

  function scheduleSave(delay = 250) {
    if (disposed) return
    if (saveTimer !== null) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      cache.persist()
    }, delay)
    if (saveTimer.unref) saveTimer.unref()
  }

  function markDirty() {
    cache.markDirty()
    scheduleSave()
  }

  /** Fold a live session's full in-memory log once (cheap, synchronous). */
  function foldLiveSession(session) {
    const state = cache.ensure(session.id)
    if (state.kind !== 'live') {
      foldAll(state, session.events)
      state.kind = 'live'
      markDirty()
      return
    }
    if (state.consumed < session.events.length) {
      foldNewEvents(state, session.events.slice(state.consumed))
      markDirty()
    }
  }

  function onSessionEvent(session, event) {
    try {
      const state = cache.ensure(session.id)
      if (state.kind !== 'live') {
        foldAll(state, session.events)
        state.kind = 'live'
        markDirty()
        return
      }
      if (event.seq < state.consumed) return
      if (event.seq !== state.consumed) {
        // The listener missed events (for example a restore raced activation):
        // the in-memory log is authoritative, so catch up from it.
        foldAll(state, session.events)
        markDirty()
        return
      }
      foldNewEvents(state, [event])
      markDirty()
    } catch (error) {
      log(ctx, `dsh-token-stats: live fold failed for "${session.id}": ${errorMessage(error)}`)
    }
  }

  async function foldPersisted(sessionPersistence, attachedIds) {
    const snapshots = typeof sessionPersistence.listSnapshots === 'function'
      ? await sessionPersistence.listSnapshots()
      : null
    const revisionOf = new Map()
    const headers = []
    if (snapshots !== null) {
      for (const entry of snapshots) {
        headers.push(entry.header)
        if (entry.revision !== undefined && entry.revision !== null) {
          revisionOf.set(entry.header.id, String(entry.revision))
        }
      }
    } else if (typeof sessionPersistence.list === 'function') {
      headers.push(...await sessionPersistence.list())
    }

    const liveNow = ctx.get('sessions')
    const seen = new Set()
    for (const meta of headers) {
      seen.add(meta.id)
      if (attachedIds.has(meta.id) || liveNow?.get(meta.id) !== undefined) continue
      const state = cache.ensure(meta.id)
      const revision = revisionOf.get(meta.id) ?? ''
      if (state.kind === 'persisted' && state.revision === revision && revision !== '') continue

      try {
        const fromSeq = state.kind === 'persisted' ? state.consumed : 0
        const { events } = await sessionPersistence.readFrom(meta.id, fromSeq)
        if (state.kind !== 'persisted') {
          foldAll(state, events)
        } else if (events.length === 0 && state.consumed > 0) {
          // Empty delta after a cached non-empty fold means truncation/rewrite.
          const { events: allEvents } = await sessionPersistence.readFrom(meta.id, 0)
          foldAll(state, allEvents)
        } else {
          try {
            foldNewEvents(state, events)
          } catch {
            const { events: allEvents } = await sessionPersistence.readFrom(meta.id, 0)
            foldAll(state, allEvents)
          }
        }
        state.kind = 'persisted'
        state.revision = revision
        markDirty()
      } catch (error) {
        log(ctx, `dsh-token-stats: reading persisted session "${meta.id}" failed: ${errorMessage(error)}`)
      }
    }

    for (const id of cache.sessions.keys()) {
      if (!attachedIds.has(id) && !seen.has(id)) cache.delete(id)
    }
  }

  async function doSync() {
    await cache.load()
    const sessionPersistence = ctx.get('sessionPersistence')
    const sessions = ctx.get('sessions')
    const attachedIds = new Set()
    if (sessions !== undefined) {
      for (const session of sessions.list()) {
        attachedIds.add(session.id)
        foldLiveSession(session)
      }
    }
    if (sessionPersistence !== undefined) await foldPersisted(sessionPersistence, attachedIds)
    cache.prune(config.retainDays, Date.now())
    await cache.persist()
  }

  function sync() {
    if (!syncRunning) {
      syncRunning = true
      syncTail = doSync().finally(() => {
        syncRunning = false
      })
    }
    return syncTail
  }

  return {
    cache,
    resolveTimezone(requested) {
      return resolveTimezone(config, requested)
    },
    weekStart() {
      return config.weekStart
    },
    sync,
    onSessionEvent,
    async flush() {
      await cache.persist()
    },
    dispose() {
      disposed = true
      if (saveTimer !== null) clearTimeout(saveTimer)
      saveTimer = null
    },
    states() {
      return cache.sessions.values()
    },
  }
}

function readRange(req, granularity, nowMs) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const maxDays = GRANULARITY_RANGE_DAYS[granularity]
  const defaultFrom = nowMs - maxDays * DAY_MS

  let fromMs = safeNumber(url.searchParams.get('fromMs')) ?? defaultFrom
  let toMs = safeNumber(url.searchParams.get('toMs')) ?? nowMs
  fromMs = Math.floor(fromMs)
  toMs = Math.floor(toMs)
  if (toMs > nowMs) toMs = nowMs
  if (fromMs < 0) fromMs = 0
  if (toMs < fromMs || toMs - fromMs > maxDays * DAY_MS + HOUR_MS) {
    throw new Error(`dsh-token-stats: invalid range for ${granularity} (max ${maxDays} days)`)
  }
  return { fromMs, toMs }
}

function seriesOptions(req, config, nowMs) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const granularity = url.searchParams.get('granularity') ?? 'day'
  if (!assertGranularity(granularity)) throw new Error('dsh-token-stats: invalid granularity')
  const metric = url.searchParams.get('metric') ?? 'totalTokens'
  if (!assertMetric(metric)) throw new Error('dsh-token-stats: invalid metric')
  const { fromMs, toMs } = readRange(req, granularity, nowMs)
  return {
    granularity,
    metric,
    fromMs,
    toMs,
    timeZone: resolveTimezone(config, url.searchParams.get('timezone')),
    weekStart: config.weekStart,
    nowMs,
  }
}

async function handleSummary(ctx, runtime, config, req, res) {
  if (rejectForeignCaller(req, res)) return
  const nowMs = Date.now()
  const url = new URL(req.url ?? '/', 'http://localhost')
  let fromMs = safeNumber(url.searchParams.get('fromMs')) ?? 0
  let toMs = safeNumber(url.searchParams.get('toMs')) ?? nowMs
  fromMs = Math.max(0, Math.floor(fromMs))
  toMs = Math.min(nowMs, Math.floor(toMs))
  if (toMs < fromMs) {
    sendJson(res, 400, { ok: false, error: 'bad-request', message: 'dsh-token-stats: toMs must be >= fromMs' })
    return
  }
  let timeZone
  try {
    timeZone = runtime.resolveTimezone(url.searchParams.get('timezone'))
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad-request', message: errorMessage(error) })
    return
  }
  try {
    await runtime.sync()
    const totals = summarizeRange(mergeFoldStates(runtime.states()), {
      timeZone,
      fromMs,
      toMs,
      nowMs,
    })
    sendJson(res, 200, { ok: true, timeZone, fromMs, toMs, ...totals })
  } catch (error) {
    log(ctx, `dsh-token-stats: summary failed: ${errorMessage(error)}`)
    sendJson(res, 500, { ok: false, error: 'internal', message: errorMessage(error) })
  }
}

async function handleSeries(ctx, runtime, config, req, res) {
  if (rejectForeignCaller(req, res)) return
  const nowMs = Date.now()
  let options
  try {
    options = seriesOptions(req, config, nowMs)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'bad-request', message: errorMessage(error) })
    return
  }
  try {
    await runtime.sync()
    const series = buildSeries(mergeFoldStates(runtime.states()), options)
    sendJson(res, 200, { ok: true, ...series })
  } catch (error) {
    log(ctx, `dsh-token-stats: series failed: ${errorMessage(error)}`)
    sendJson(res, 500, { ok: false, error: 'internal', message: errorMessage(error) })
  }
}

async function handleBreakdown(ctx, runtime, config, req, res) {
  if (rejectForeignCaller(req, res)) return
  const nowMs = Date.now()
  const url = new URL(req.url ?? '/', 'http://localhost')
  const groupBy = url.searchParams.get('groupBy') ?? 'model'
  if (groupBy !== 'model' && groupBy !== 'provider') {
    sendJson(res, 400, { ok: false, error: 'bad-request', message: 'dsh-token-stats: groupBy must be "model" or "provider"' })
    return
  }
  let fromMs = safeNumber(url.searchParams.get('fromMs')) ?? 0
  let toMs = safeNumber(url.searchParams.get('toMs')) ?? nowMs
  fromMs = Math.max(0, Math.floor(fromMs))
  toMs = Math.min(nowMs, Math.floor(toMs))
  if (toMs < fromMs) {
    sendJson(res, 400, { ok: false, error: 'bad-request', message: 'dsh-token-stats: toMs must be >= fromMs' })
    return
  }
  const limitRaw = safeNumber(url.searchParams.get('limit')) ?? 50
  const limit = Math.max(1, Math.min(100, Math.floor(limitRaw)))
  try {
    await runtime.sync()
    const rows = buildBreakdown(mergeFoldStates(runtime.states()), {
      groupBy,
      fromMs,
      toMs,
      limit,
    })
    sendJson(res, 200, { ok: true, groupBy, fromMs, toMs, rows })
  } catch (error) {
    log(ctx, `dsh-token-stats: breakdown failed: ${errorMessage(error)}`)
    sendJson(res, 500, { ok: false, error: 'internal', message: errorMessage(error) })
  }
}

async function handleHealth(ctx, runtime, req, res) {
  if (rejectForeignCaller(req, res)) return
  try {
    await runtime.sync()
    sendJson(res, 200, {
      ok: true,
      timezone: runtime.resolveTimezone(undefined),
      weekStart: runtime.weekStart(),
      sessions: runtime.cache.sessions.size,
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: 'internal', message: errorMessage(error) })
  }
}

/**
 * Cordis plugin body.
 * @param ctx - plugin context with webServer, sessions, sessionPersistence.
 * @param rawConfig - validated by the standard schemastery bridge.
 */
export function apply(ctx, rawConfig = {}) {
  const config = validateConfig(rawConfig)
  if (!config.enabled) return

  const runtime = createRuntime(ctx, config)
  void runtime.cache.load()

  ctx.on('session/event', (session, event) => {
    runtime.onSessionEvent(session, event)
  })
  ctx.on('session/flush', () => runtime.flush())

  const route = (suffix, handler) => ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${API_PATH}/${suffix}`,
      handler,
    }),
    `dsh-token-stats: ${API_PATH}/${suffix} route`,
  )

  route('summary', (req, res) => handleSummary(ctx, runtime, config, req, res))
  route('series', (req, res) => handleSeries(ctx, runtime, config, req, res))
  route('breakdown', (req, res) => handleBreakdown(ctx, runtime, config, req, res))
  route('health', (req, res) => handleHealth(ctx, runtime, req, res))

  ctx.effect(() => () => runtime.dispose(), 'dsh-token-stats: runtime disposal')
}
