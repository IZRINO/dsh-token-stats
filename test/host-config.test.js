import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  cacheFilePath,
  Config,
  resolveTimezone,
  validateConfig,
} from '../lib/index.js'

test('validateConfig accepts the documented defaults', () => {
  const config = validateConfig({})
  assert.deepEqual(config, {
    enabled: true,
    dataDir: '',
    timezone: 'system',
    weekStart: 'monday',
    retainDays: 365,
  })
})

test('validateConfig rejects unknown keys and invalid values', () => {
  assert.throws(() => validateConfig({ costEnabled: true }), /unknown config key/)
  assert.throws(() => validateConfig({ timezone: 'Mars/Olympus' }), /invalid config.timezone/)
  assert.throws(() => validateConfig({ retainDays: 1 }), /retainDays/)
})

test('standard schemastery bridge returns issues for invalid config', () => {
  const result = Config['~standard'].validate({ weekStart: 'saturday' })
  assert.equal(result.value, undefined)
  assert.equal(result.issues[0].message.includes('weekStart'), true)
})

test('resolveTimezone falls back to the host system timezone', () => {
  const resolved = resolveTimezone({ timezone: 'system' }, undefined)
  assert.equal(typeof resolved, 'string')
  assert.equal(resolved.length > 0, true)
  assert.throws(() => resolveTimezone({ timezone: 'system' }, 'Invalid/Zone'), /invalid timezone/)
})

test('cacheFilePath resolves relative dirs against DSH_HOME', () => {
  const relative = cacheFilePath({ dataDir: 'stats/token' })
  const base = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  assert.equal(relative, join(base, 'stats', 'token', 'cache.json'))
  assert.equal(cacheFilePath({ dataDir: '' }), join(base, 'storages', 'dsh-token-stats', 'cache.json'))
})
