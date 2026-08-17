import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const clientPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')

test('client bundle registers the settings.section slot through __ModuleLoader__', async () => {
  const source = await readFile(clientPath, 'utf8')
  const handoffs = []

  const fakeReact = {
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useState: (initial) => [initial, () => {}],
    createElement: (...args) => args,
    Fragment: Symbol('Fragment'),
  }

  const style = {
    dataset: {},
    textContent: '',
    remove: () => { style.removed = true },
    removed: false,
  }
  const document = {
    createElement: (tag) => {
      assert.equal(tag, 'style')
      return style
    },
    head: { appendChild: (node) => { assert.equal(node, style) } },
  }

  const registered = []
  const dictionaries = []
  const ctx = {
    effect: (callback) => {
      if (typeof callback === 'function') {
        try { return callback() } catch { return () => {} }
      }
      return () => {}
    },
    locale: {
      register: (namespace, dicts) => { dictionaries.push([namespace, dicts]) },
      bind: (namespace) => (key) => {
        const dicts = dictionaries.find(([candidate]) => candidate === namespace)?.[1]
        return dicts?.zh?.[key] ?? dicts?.en?.[key] ?? key
      },
    },
    slots: {
      inject: (slot, callback) => {
        assert.equal(slot, 'settings.section')
        registered.push(callback())
      },
      register: (options, component) => ({ options, component }),
    },
  }

  const window = {
    __ModuleLoader__: {
      load: (handoff) => {
        handoffs.push(handoff)
        const module = handoff.factory((id) => {
          assert.equal(id, 'react')
          return fakeReact
        })
        return module
      },
    },
  }

  const context = vm.createContext({ window, document, console, URLSearchParams, fetch, AbortController, Date, Intl, String, Number, Math, Object, Array, Promise, Set, Map, Symbol })
  vm.runInContext(source, context)

  assert.equal(handoffs.length, 1)
  assert.equal(handoffs[0].id, 'dsh-token-stats')

  const plugin = window.__ModuleLoader__.load(handoffs[0])
  assert.deepEqual([...plugin.inject], ['slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')
  plugin.apply(ctx)

  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0][0], 'tokenStats')
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.name, 'settings.section')
  assert.equal(registered[0].options.id, 'token-stats')
  assert.equal(registered[0].options.order, 20)
  assert.equal(registered[0].options.label(), 'Token 统计')
  assert.equal(typeof registered[0].component, 'function')
  // Regression: hook-owning components must be rendered as elements, not
  // called as plain functions. Calling LineChart(props) from TokenStatsPage
  // makes React see a different hook count between renders (React #310).
  assert.equal(source.split('LineChart({ points, t })').length - 1, 1) // function declaration only
  assert.equal(source.includes('React.createElement(LineChart, { points, t })'), true)
  // The chart must carry every usage component at once.
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens']) {
    assert.equal(source.includes(`key: '${key}'`), true)
  }
})
