import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildBreakdown,
  buildSeries,
  cacheHitRate,
  createFoldState,
  deserializeFoldState,
  foldNewEvents,
  mergeFoldStates,
  serializeFoldState,
  summarizeRange,
  totalTokens,
} from '../lib/usage-fold.js'

const HOUR = 3_600_000
const DAY = 86_400_000

function at(time, seq, type, data) {
  return { seq, time, type, data }
}

test('usage chunk followed by assistant/message replaces the same turn/step sample', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    }),
    at(t0, 1, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4 } },
    }),
    at(t0, 2, 'assistant/message', {
      turn: 1,
      step: 1,
      usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 6, cacheWriteTokens: 2 },
      message: { source: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    }),
  ])

  const merged = mergeFoldStates([state])
  const summary = summarizeRange(merged, { timeZone: 'UTC', fromMs: t0, toMs: t0 })
  assert.equal(summary.inputTokens, 12)
  assert.equal(summary.outputTokens, 8)
  assert.equal(summary.cacheReadTokens, 6)
  assert.equal(summary.cacheWriteTokens, 2)
  assert.equal(summary.calls, 1)
  assert.equal(summary.totalTokens, 28)
})

test('usage chunk without source model falls back to latest request/header model', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'request/header', {
      header: { config: { provider: 'pi-ai', model: 'deepseek-chat' } },
    }),
    at(t0, 1, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } },
    }),
  ])

  const rows = buildBreakdown(mergeFoldStates([state]), { fromMs: t0, toMs: t0 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key, 'pi-ai/deepseek-chat')
  assert.equal(rows[0].calls, 1)
})

test('assistant/message usage is ignored when malformed and no crash occurs', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'assistant/message', {
      turn: 1,
      step: 1,
      usage: { inputTokens: 'many', outputTokens: -1 },
    }),
  ])
  assert.equal(state.consumed, 1)
  assert.equal(state.byHour.size, 0)
})

test('hour series fills zero buckets across the requested range', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } },
    }),
  ])
  const series = buildSeries(mergeFoldStates([state]), {
    granularity: 'hour',
    timeZone: 'UTC',
    fromMs: t0,
    toMs: t0 + 3 * HOUR,
    metric: 'totalTokens',
    nowMs: t0,
  })
  assert.equal(series.points.length, 4)
  assert.equal(series.points[0].totalTokens, 7)
  assert.equal(series.points[1].totalTokens, 0)
  assert.equal(series.points[3].totalTokens, 0)
})

test('day/week/month rollups follow the configured timezone and week start', () => {
  const state = createFoldState()
  // 2026-08-16T16:00:00Z is already 2026-08-17 00:00 in Asia/Shanghai.
  const t0 = Date.parse('2026-08-16T16:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
    }),
  ])

  const utcDay = buildSeries(mergeFoldStates([state]), {
    granularity: 'day',
    timeZone: 'UTC',
    fromMs: t0,
    toMs: t0,
    nowMs: t0,
  })
  const shanghaiDay = buildSeries(mergeFoldStates([state]), {
    granularity: 'day',
    timeZone: 'Asia/Shanghai',
    fromMs: t0,
    toMs: t0,
    nowMs: t0,
  })
  assert.equal(utcDay.points[0].key, '2026-08-16')
  assert.equal(shanghaiDay.points[0].key, '2026-08-17')

  const week = buildSeries(mergeFoldStates([state]), {
    granularity: 'week',
    timeZone: 'Asia/Shanghai',
    weekStart: 'monday',
    fromMs: t0,
    toMs: t0,
    nowMs: t0,
  })
  assert.equal(week.points[0].key, '2026-08-17')

  const month = buildSeries(mergeFoldStates([state]), {
    granularity: 'month',
    timeZone: 'Asia/Shanghai',
    fromMs: t0,
    toMs: t0,
    nowMs: t0,
  })
  assert.equal(month.points[0].key, '2026-08')
})

test('cache hit rate is prompt-side and null with no prompt tokens', () => {
  assert.equal(cacheHitRate({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 5, calls: 1 }), 25)
  assert.equal(cacheHitRate({ inputTokens: 0, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 }), null)
})

test('fold state survives a JSON serialize/deserialize roundtrip', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  foldNewEvents(state, [
    at(t0, 0, 'request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } },
    }),
    at(t0, 1, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 7, outputTokens: 9, cacheReadTokens: 1 } },
    }),
  ])
  state.kind = 'persisted'
  state.revision = 'rev-1'

  const parsed = deserializeFoldState(JSON.parse(JSON.stringify(serializeFoldState(state))))
  const original = summarizeRange(mergeFoldStates([state]), { timeZone: 'UTC', fromMs: t0, toMs: t0 })
  const restored = summarizeRange(mergeFoldStates([parsed]), { timeZone: 'UTC', fromMs: t0, toMs: t0 })
  assert.deepEqual(restored, original)
  assert.equal(parsed.currentModel, 'deepseek-official/deepseek-chat')
  assert.equal(parsed.lastUsage.key, '1:1')
})

test('foldNewEvents rejects seq gaps instead of silently dropping data', () => {
  const state = createFoldState()
  const t0 = Date.parse('2026-08-17T02:00:00Z')
  assert.throws(() => foldNewEvents(state, [
    at(t0, 2, 'assistant/chunk', {
      turn: 1,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    }),
  ]), /seq gap/)
})

test('totalTokens never double counts reasoning-related fields because only four buckets exist', () => {
  const buckets = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, calls: 1 }
  assert.equal(totalTokens(buckets), 10)
})
