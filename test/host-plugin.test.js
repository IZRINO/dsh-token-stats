import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const HOUR = 3_600_000

function mockRes() {
  let status = 0
  let body = ''
  return {
    writeHead(code) { status = code },
    end(value) { body = value ?? '' },
    json() { return JSON.parse(body) },
    statusCode() { return status },
  }
}

function mockReq(url = '/', options = {}) {
  return {
    method: options.method ?? 'GET',
    url,
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    headers: { host: options.host ?? '127.0.0.1:3080' },
  }
}

async function pluginHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-host-'))
  const liveTime = Date.now() - HOUR
  const persistedTime = Date.now() - 2 * 24 * HOUR
  const events = [
    {
      seq: 0,
      time: liveTime,
      type: 'request/header',
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
    },
    {
      seq: 1,
      time: liveTime,
      type: 'assistant/chunk',
      data: { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2 } } },
    },
  ]
  const session = { id: 'session-1', events }
  const persisted = [
    { header: { id: 'session-2' }, revision: 'r2' },
  ]
  const persistedEvents = [
    {
      seq: 0,
      time: persistedTime,
      type: 'assistant/message',
      data: { turn: 1, step: 1, usage: { inputTokens: 5, outputTokens: 3 }, message: { source: { provider: 'pi-ai', model: 'deepseek-chat' } } },
    },
  ]
  const routes = new Map()
  const listeners = new Map()
  const services = {
    webServer: { register: (route) => { routes.set(route.path, route.handler) } },
    sessions: {
      list: () => [session],
      get: (id) => (id === session.id ? session : undefined),
    },
    sessionPersistence: {
      listSnapshots: async () => persisted,
      readFrom: async (id, fromSeq) => {
        if (id === 'session-2') return { meta: persisted[0].header, events: persistedEvents.filter((event) => event.seq >= fromSeq) }
        return { meta: { id }, events: [] }
      },
    },
  }
  const ctx = {
    get: (key) => services[key],
    on: (event, listener) => { listeners.set(event, listener) },
    effect: (callback) => {
      if (typeof callback === 'function') {
        try { return callback() } catch { return () => {} }
      }
      return () => {}
    },
    webServer: services.webServer,
  }
  apply(ctx, { dataDir: dir })
  await listeners.get('session/event')(session, events[1])
  await listeners.get('session/flush')(session)
  return { dir, routes, listeners }
}

test('host plugin registers loopback routes and serves live + persisted sessions', async () => {
  const { dir, routes } = await pluginHarness()
  try {
    assert.deepEqual([...routes.keys()].sort(), [
      '/api/token-stats/breakdown',
      '/api/token-stats/health',
      '/api/token-stats/series',
      '/api/token-stats/summary',
    ])

    const fromMs = Date.now() - 4 * 24 * HOUR
    const toMs = Date.now()
    const res = mockRes()
    await routes.get('/api/token-stats/series')(
      mockReq(`/api/token-stats/series?granularity=day&metric=totalTokens&fromMs=${fromMs}&toMs=${toMs}&timezone=UTC`),
      res,
    )
    const body = res.json()
    assert.equal(body.ok, true)
    assert.equal(body.points.some((point) => point.totalTokens === 8 && point.calls === 1), true) // persisted session-2
    assert.equal(body.points.some((point) => point.totalTokens === 16 && point.calls === 1), true) // live session-1
    assert.equal(body.points.reduce((sum, point) => sum + point.totalTokens, 0), 24)

    const summaryRes = mockRes()
    await routes.get('/api/token-stats/summary')(mockReq(`/api/token-stats/summary?fromMs=${fromMs}&toMs=${toMs}&timezone=UTC`), summaryRes)
    const summary = summaryRes.json()
    assert.equal(summary.ok, true)
    assert.equal(summary.totalTokens, 24)
    assert.equal(summary.calls, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host API rejects non-loopback callers', async () => {
  const { dir, routes } = await pluginHarness()
  try {
    const res = mockRes()
    await routes.get('/api/token-stats/health')(
      mockReq('/api/token-stats/health', { remoteAddress: '8.8.8.8', host: 'example.com' }),
      res,
    )
    assert.equal(res.statusCode(), 403)
    assert.equal(res.json().ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
