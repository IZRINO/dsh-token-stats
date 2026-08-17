import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CacheStore } from '../lib/cache-store.js'
import { buildBreakdown, foldNewEvents, mergeFoldStates } from '../lib/usage-fold.js'

const HOUR = 3_600_000

test('cache persists fold states atomically and reloads them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-'))
  const file = join(dir, 'cache.json')
  try {
    const cache = new CacheStore({ file })
    await cache.load()

    const state = cache.ensure('session-1')
    const t0 = Date.parse('2026-08-17T02:00:00Z')
    foldNewEvents(state, [
      { seq: 0, time: t0, type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } } } },
    ])
    cache.markDirty()
    await cache.persist()

    const text = await readFile(file, 'utf8')
    assert.equal(JSON.parse(text).schema, 1)
    assert.equal(JSON.parse(text).sessions['session-1'].consumed, 1)

    const reloaded = new CacheStore({ file })
    await reloaded.load()
    const rows = buildBreakdown(mergeFoldStates(reloaded.sessions.values()), { fromMs: t0, toMs: t0 })
    assert.equal(rows[0].totalTokens, 8)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache prune removes hourly buckets older than retainDays', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-'))
  const file = join(dir, 'cache.json')
  try {
    const cache = new CacheStore({ file })
    await cache.load()
    const state = cache.ensure('session-1')
    const oldTime = Date.parse('2026-01-01T00:00:00Z')
    const newTime = Date.parse('2026-08-17T00:00:00Z')
    foldNewEvents(state, [
      { seq: 0, time: oldTime, type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } } } },
      { seq: 1, time: newTime, type: 'assistant/message', data: { turn: 1, step: 2, usage: { inputTokens: 2, outputTokens: 2 } } },
    ])
    cache.prune(7, newTime)
    assert.equal(state.byHour.has(Math.floor(oldTime / HOUR) * HOUR), false)
    assert.equal(state.byHour.has(Math.floor(newTime / HOUR) * HOUR), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('corrupt cache degrades to empty instead of throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-token-stats-'))
  const file = join(dir, 'cache.json')
  try {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(file, '{not-json', 'utf8')
    const cache = new CacheStore({ file, log: () => {} })
    await cache.load()
    assert.equal(cache.sessions.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
