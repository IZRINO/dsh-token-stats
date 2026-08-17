/**
 * Atomic JSON cache for derived per-session fold states.
 *
 * The session logs remain the source of truth; this file only prevents
 * replaying every log on every request. It is safe to delete at any time.
 *
 * @module dsh-token-stats/lib/cache-store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  createFoldState,
  deserializeFoldState,
  pruneFoldState,
  serializeFoldState,
} from './usage-fold.js'

const CACHE_SCHEMA_VERSION = 1

export class CacheStore {
  /**
   * @param {object} options
   * @param {string} options.file absolute cache file path
   * @param {import('./usage-fold.js').FoldStateFactory} [options.createFoldState]
   * @param {typeof console.error} [options.log]
   */
  constructor({ file, log = console.error }) {
    this.file = file
    this.log = log
    this.sessions = new Map()
    this.dirty = false
    this.writeTail = Promise.resolve()
    this.loaded = false
    this.loadPromise = undefined
  }

  /** Load the cache once. Missing or corrupt cache degrades to an empty one. */
  async load() {
    if (this.loadPromise === undefined) {
      this.loadPromise = this.#loadOnce()
    }
    return this.loadPromise
  }

  async #loadOnce() {
    try {
      const text = await readFile(this.file, 'utf8')
      const raw = JSON.parse(text)
      if (raw === null || typeof raw !== 'object' || raw.schema !== CACHE_SCHEMA_VERSION) return
      if (raw.sessions === null || typeof raw.sessions !== 'object') return
      for (const [id, state] of Object.entries(raw.sessions)) {
        const parsed = deserializeFoldState(state)
        if (parsed.consumed === 0 && parsed.byHour.size === 0) continue
        const existing = this.sessions.get(id)
        if (existing === undefined
          || parsed.consumed > existing.consumed
          || (parsed.consumed === existing.consumed && parsed.byHour.size > existing.byHour.size)) {
          this.sessions.set(id, parsed)
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log(`dsh-token-stats: cache load failed, starting empty: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      this.loaded = true
    }
  }

  get(id) {
    return this.sessions.get(id)
  }

  ensure(id) {
    let state = this.sessions.get(id)
    if (state === undefined) {
      state = createFoldState()
      this.sessions.set(id, state)
    }
    return state
  }

  delete(id) {
    this.sessions.delete(id)
    this.dirty = true
  }

  /** Mark all session buckets older than retainDays for pruning, then persist. */
  prune(retainDays, nowMs) {
    for (const state of this.sessions.values()) {
      pruneFoldState(state, retainDays, nowMs)
    }
    this.dirty = true
  }

  markDirty() {
    this.dirty = true
  }

  /** Serialize the cache to a temporary file and atomically rename it. */
  persist() {
    if (!this.dirty) return this.writeTail
    const snapshot = this.#snapshot()
    this.dirty = false
    this.writeTail = this.writeTail.then(async () => {
      const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
      await mkdir(dirname(this.file), { recursive: true })
      await writeFile(tmp, `${JSON.stringify(snapshot)}\n`, 'utf8')
      await rename(tmp, this.file)
    }).catch((error) => {
      this.dirty = true
      this.log(`dsh-token-stats: cache persist failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return this.writeTail
  }

  #snapshot() {
    const sessions = {}
    for (const [id, state] of this.sessions) {
      sessions[id] = serializeFoldState(state)
    }
    return {
      schema: CACHE_SCHEMA_VERSION,
      updatedAt: Date.now(),
      sessions,
    }
  }
}
