/**
 * dsh-token-stats — browser half.
 *
 * Hand-written DSH client bundle (zero build step). It registers the
 * `settings.section` page and renders an SVG line chart for hour/day/week/month
 * token usage. Data is fetched from the host half's loopback-only API.
 *
 * @module dsh-token-stats/lib/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-token-stats',
  factory: (require) => {
    const React = require('react')
    const { useEffect, useMemo, useState } = React

    const NS = 'tokenStats'

    const zh = {
      nav: 'Token 统计',
      title: 'Token 用量统计',
      subtitle: '全部会话 · 小时到月 · 本地聚合',
      loading: '正在加载…',
      error: '加载失败',
      empty: '当前范围内没有 token 用量数据',
      retry: '重试',
      refresh: '刷新',
      hour: '小时',
      day: '天',
      week: '周',
      month: '月',
      totalTokens: '总 Token',
      inputTokens: '输入',
      outputTokens: '输出',
      cacheReadTokens: '缓存读',
      cacheWriteTokens: '缓存写',
      calls: '调用次数',
      cacheHitRate: '缓存命中率',
      activeDays: '活跃天数',
      generatedAt: '统计时间',
      breakdown: '按模型',
      model: '模型',
      timezone: '时区',
      partial: '当前周期尚未结束',
      value: '数值',
    }

    const en = {
      nav: 'Token stats',
      title: 'Token usage',
      subtitle: 'All sessions · hourly to monthly · local aggregation',
      loading: 'Loading…',
      error: 'Failed to load',
      empty: 'No token usage in this range',
      retry: 'Retry',
      refresh: 'Refresh',
      hour: 'Hour',
      day: 'Day',
      week: 'Week',
      month: 'Month',
      totalTokens: 'Total tokens',
      inputTokens: 'Input',
      outputTokens: 'Output',
      cacheReadTokens: 'Cache read',
      cacheWriteTokens: 'Cache write',
      calls: 'Calls',
      cacheHitRate: 'Cache hit',
      activeDays: 'Active days',
      generatedAt: 'Generated at',
      breakdown: 'By model',
      model: 'Model',
      timezone: 'Timezone',
      partial: 'Current period is not finished',
      value: 'Value',
    }

    const fallbackT = (key) => zh[key] ?? key

    const css = `
.dsh-token-stats{display:flex;flex-direction:column;gap:14px;min-width:0;font-size:13px}
.dsh-token-stats__head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.dsh-token-stats__title{margin:0;font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.dsh-token-stats__sub{margin:2px 0 0;font-size:11px;color:var(--dsw-alias-label-tertiary,#888)}
.dsh-token-stats__refresh{cursor:pointer;border:1px solid var(--dsw-alias-border-l2,#ddd);background:var(--dsw-alias-fill-l1,transparent);color:var(--dsw-alias-label-primary,inherit);border-radius:8px;padding:4px 10px;font:inherit;font-size:12px}
.dsh-token-stats__refresh:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dsh-token-stats__cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.dsh-token-stats__card{border:1px solid var(--dsw-alias-border-l2,#ddd);background:var(--dsw-alias-fill-l1,transparent);border-radius:10px;padding:9px 10px;min-width:0}
.dsh-token-stats__card-value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-token-stats__card-label{font-size:11px;color:var(--dsw-alias-label-tertiary,#888);margin-top:2px}
.dsh-token-stats__toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-token-stats__seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l2,#ddd);border-radius:8px;overflow:hidden}
.dsh-token-stats__seg button{cursor:pointer;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#555);padding:4px 10px;font:inherit;font-size:12px}
.dsh-token-stats__seg button[data-active="true"]{background:var(--dsw-alias-accent-brand,#1f6feb);color:#fff}
.dsh-token-stats__select{border:1px solid var(--dsw-alias-border-l2,#ddd);background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,inherit);border-radius:8px;padding:4px 8px;font:inherit;font-size:12px}
.dsh-token-stats__chart{position:relative;border:1px solid var(--dsw-alias-border-l2,#ddd);border-radius:10px;padding:10px 12px 6px;min-width:0}
.dsh-token-stats__chart-body{position:relative}
.dsh-token-stats__chart svg{display:block;width:100%;height:auto}
.dsh-token-stats__legend{display:flex;flex-wrap:wrap;gap:6px 14px;margin:2px 0 8px}
.dsh-token-stats__legendItem{cursor:pointer;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#555);padding:0;font:inherit;font-size:11px;display:inline-flex;align-items:center;gap:5px}
.dsh-token-stats__legendItem[data-hidden="true"]{opacity:.45;text-decoration:line-through}
.dsh-token-stats__legendSwatch{width:10px;height:10px;border-radius:3px;flex:none}
.dsh-token-stats__chart-line{fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.dsh-token-stats__chart-line--total{stroke-dasharray:5 4}
.dsh-token-stats__chart-axis{stroke:var(--dsw-alias-border-l2,#ddd);stroke-width:1}
.dsh-token-stats__chart-text{fill:var(--dsw-alias-label-tertiary,#888);font-size:10px}
.dsh-token-stats__dot{stroke:var(--dsw-alias-bg-overlay,#fff);stroke-width:1.5}
.dsh-token-stats__tooltip{position:absolute;top:8px;pointer-events:none;transform:translateX(-50%);background:var(--dsw-alias-bg-overlay,#fff);border:1px solid var(--dsw-alias-border-l2,#ddd);border-radius:8px;padding:6px 8px;font-size:11px;line-height:16px;box-shadow:var(--dsw-shadow-lv1,0 4px 16px rgba(0,0,0,.12));white-space:nowrap;z-index:2}
.dsh-token-stats__tooltip b{color:var(--dsw-alias-label-primary,inherit)}
.dsh-token-stats__tooltipRow{display:flex;align-items:center;gap:5px;white-space:nowrap}
.dsh-token-stats__note{font-size:11px;color:var(--dsw-alias-label-caption,#999)}
.dsh-token-stats__table{width:100%;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}
.dsh-token-stats__table th,.dsh-token-stats__table td{text-align:right;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,#eee)}
.dsh-token-stats__table th:first-child,.dsh-token-stats__table td:first-child{text-align:left}
.dsh-token-stats__table th{color:var(--dsw-alias-label-tertiary,#888);font-weight:500;font-size:11px}
.dsh-token-stats__error{color:var(--dsw-alias-state-error-primary,#c0392b);font-size:12px}
`

    const GRANULARITYS = ['hour', 'day', 'week', 'month']
    const CHART_SERIES = [
      { key: 'inputTokens', color: '#1f6feb' },
      { key: 'cacheReadTokens', color: '#d97706' },
      { key: 'cacheWriteTokens', color: '#7c3aed' },
      { key: 'outputTokens', color: '#16a34a' },
      { key: 'totalTokens', color: '#64748b', total: true },
    ]
    const RANGE_DAYS = { hour: 1, day: 30, week: 84, month: 365 }

    function compactNumber(value) {
      const abs = Math.abs(value)
      if (abs >= 1e9) return `${(value / 1e9).toFixed(1)}B`
      if (abs >= 1e6) return `${(value / 1e6).toFixed(1)}M`
      if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`
      return String(Math.round(value))
    }

    function formatMetric(value, metric) {
      if (value === null || value === undefined) return '—'
      if (metric === 'cacheHitRate') return `${value.toFixed(1)}%`
      if (metric === 'calls') return String(value)
      return compactNumber(value)
    }

    function LineChart({ points, t }) {
      const [hover, setHover] = useState(null)
      const [hidden, setHidden] = useState(() => new Set())
      const width = 800
      const height = 240
      const padLeft = 52
      const padRight = 12
      const padTop = 12
      const padBottom = 26
      const innerWidth = width - padLeft - padRight
      const innerHeight = height - padTop - padBottom

      const model = useMemo(() => {
        const visible = CHART_SERIES.filter((series) => !hidden.has(series.key))
        let max = 0
        for (const point of points) {
          for (const series of visible) {
            const value = point[series.key]
            if (Number.isFinite(value)) max = Math.max(max, value)
          }
        }
        if (max === 0) max = 1
        const x = (index) => padLeft + (points.length <= 1 ? innerWidth / 2 : (index / (points.length - 1)) * innerWidth)
        const y = (value) => padTop + innerHeight - (Math.max(0, value) / max) * innerHeight
        return { visible, max, x, y }
      }, [points, hidden, innerWidth, innerHeight])

      if (points.length === 0) return null

      const lineFor = (key) => points.map((point, index) => {
        const value = Number.isFinite(point[key]) ? point[key] : 0
        return `${index === 0 ? 'M' : 'L'}${model.x(index).toFixed(1)},${model.y(value).toFixed(1)}`
      }).join(' ')
      const xLabels = [0, Math.floor((points.length - 1) / 2), points.length - 1].filter((v, i, a) => a.indexOf(v) === i)
      const yTicks = [0, 0.5, 1].map((ratio) => model.max * ratio)

      function onMove(event) {
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = (event.clientX - rect.left) / rect.width
        const index = Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1))))
        setHover(index)
      }

      function toggleSeries(key) {
        setHidden((previous) => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const tooltip = hover !== null && points[hover] !== undefined ? points[hover] : null

      return React.createElement('div', { className: 'dsh-token-stats__chart' },
        React.createElement('div', { className: 'dsh-token-stats__legend' },
          CHART_SERIES.map((series) => React.createElement('button', {
            key: series.key,
            type: 'button',
            className: 'dsh-token-stats__legendItem',
            'data-hidden': hidden.has(series.key) ? 'true' : 'false',
            onClick: () => toggleSeries(series.key),
          },
            React.createElement('span', { className: 'dsh-token-stats__legendSwatch', style: { background: series.color } }),
            t(series.key),
          )),
        ),
        React.createElement('div', { className: 'dsh-token-stats__chart-body', onMouseMove: onMove, onMouseLeave: () => setHover(null) },
          tooltip !== null
            ? React.createElement('div', {
              className: 'dsh-token-stats__tooltip',
              style: { left: `${(model.x(hover) / width) * 100}%` },
            },
              React.createElement('div', null, tooltip.label, tooltip.partial ? ' *' : ''),
              model.visible.map((series) => React.createElement('div', { key: series.key, className: 'dsh-token-stats__tooltipRow' },
                React.createElement('span', { className: 'dsh-token-stats__legendSwatch', style: { background: series.color } }),
                t(series.key), ': ',
                React.createElement('b', null, formatMetric(tooltip[series.key], series.key)),
              )),
            )
            : null,
          React.createElement('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'token usage line chart' },
            yTicks.map((tick) => React.createElement('g', { key: `tick-${tick}` },
              React.createElement('line', { className: 'dsh-token-stats__chart-axis', x1: padLeft, x2: width - padRight, y1: model.y(tick), y2: model.y(tick) }),
              React.createElement('text', { className: 'dsh-token-stats__chart-text', x: padLeft - 6, y: model.y(tick) + 3, textAnchor: 'end' }, compactNumber(tick)))),
            model.visible.map((series) => React.createElement('path', {
              key: series.key,
              className: `dsh-token-stats__chart-line${series.total === true ? ' dsh-token-stats__chart-line--total' : ''}`,
              style: { stroke: series.color },
              d: lineFor(series.key),
            })),
            xLabels.map((index) => React.createElement('text', {
              key: `x-${index}`,
              className: 'dsh-token-stats__chart-text',
              x: model.x(index),
              y: height - 8,
              textAnchor: index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle',
            }, points[index]?.label ?? '')),
            tooltip !== null
              ? model.visible.map((series) => React.createElement('circle', {
                key: `dot-${series.key}`,
                className: 'dsh-token-stats__dot',
                cx: model.x(hover),
                cy: model.y(Number.isFinite(tooltip[series.key]) ? tooltip[series.key] : 0),
                r: 4,
                style: { fill: series.color, stroke: series.color },
              }))
              : null,
          ),
        ),
      )
    }

    function SummaryCards({ summary, t }) {
      const cards = [
        { label: t('totalTokens'), value: formatMetric(summary?.totalTokens, 'totalTokens') },
        { label: t('calls'), value: formatMetric(summary?.calls, 'calls') },
        { label: t('cacheHitRate'), value: summary?.cacheHitRate === null || summary?.cacheHitRate === undefined ? '—' : `${summary.cacheHitRate.toFixed(1)}%` },
        { label: t('activeDays'), value: String(summary?.activeDays ?? 0) },
      ]
      return React.createElement('div', { className: 'dsh-token-stats__cards' },
        cards.map((card) => React.createElement('div', { key: card.label, className: 'dsh-token-stats__card' },
          React.createElement('div', { className: 'dsh-token-stats__card-value' }, card.value),
          React.createElement('div', { className: 'dsh-token-stats__card-label' }, card.label),
        )),
      )
    }

    function BreakdownTable({ rows, t }) {
      if (!Array.isArray(rows) || rows.length === 0) return null
      return React.createElement('div', null,
        React.createElement('h3', { className: 'dsh-token-stats__sub' }, t('breakdown')),
        React.createElement('table', { className: 'dsh-token-stats__table' },
          React.createElement('thead', null,
            React.createElement('tr', null,
              React.createElement('th', null, t('model')),
              React.createElement('th', null, t('inputTokens')),
              React.createElement('th', null, t('outputTokens')),
              React.createElement('th', null, t('cacheReadTokens')),
              React.createElement('th', null, t('cacheWriteTokens')),
              React.createElement('th', null, t('calls')),
              React.createElement('th', null, t('totalTokens')),
            )),
          React.createElement('tbody', null,
            rows.map((row) => React.createElement('tr', { key: row.key },
              React.createElement('td', null, row.key),
              React.createElement('td', null, compactNumber(row.inputTokens)),
              React.createElement('td', null, compactNumber(row.outputTokens)),
              React.createElement('td', null, compactNumber(row.cacheReadTokens)),
              React.createElement('td', null, compactNumber(row.cacheWriteTokens)),
              React.createElement('td', null, row.calls),
              React.createElement('td', null, compactNumber(row.totalTokens)),
            )),
          ),
        ),
      )
    }

    function TokenStatsPage(props) {
      const t = typeof props?.t === 'function' ? props.t : fallbackT
      const [granularity, setGranularity] = useState('day')
      const [refreshToken, setRefreshToken] = useState(0)
      const [state, setState] = useState({ loading: true, error: null, series: null, summary: null, breakdown: null })

      useEffect(() => {
        const timer = setInterval(() => setRefreshToken((value) => value + 1), 60_000)
        return () => clearInterval(timer)
      }, [])

      useEffect(() => {
        const controller = new AbortController()
        const toMs = Date.now()
        const fromMs = toMs - RANGE_DAYS[granularity] * 86_400_000
        const params = new URLSearchParams({ granularity, fromMs: String(fromMs), toMs: String(toMs) })
        setState({ loading: true, error: null, series: null, summary: null, breakdown: null })

        Promise.all([
          fetch(`/api/token-stats/series?${params}`, { signal: controller.signal }).then(async (response) => {
            const body = await response.json()
            if (!response.ok || body.ok !== true) throw new Error(body.message ?? `series ${response.status}`)
            return body
          }),
          fetch(`/api/token-stats/summary?${params}`, { signal: controller.signal }).then(async (response) => {
            const body = await response.json()
            if (!response.ok || body.ok !== true) throw new Error(body.message ?? `summary ${response.status}`)
            return body
          }),
          fetch(`/api/token-stats/breakdown?${params}`, { signal: controller.signal }).then(async (response) => {
            const body = await response.json()
            if (!response.ok || body.ok !== true) throw new Error(body.message ?? `breakdown ${response.status}`)
            return body
          }),
        ]).then(([series, summary, breakdown]) => {
          if (!controller.signal.aborted) {
            setState({ loading: false, error: null, series, summary, breakdown })
          }
        }).catch((error) => {
          if (!controller.signal.aborted) {
            setState((previous) => ({ ...previous, loading: false, error: error instanceof Error ? error.message : String(error) }))
          }
        })
        return () => controller.abort()
      }, [granularity, refreshToken])

      const points = state.series?.points ?? []
      const hasPoints = points.length > 0

      return React.createElement('div', { className: 'dsh-token-stats' },
        React.createElement('div', { className: 'dsh-token-stats__head' },
          React.createElement('div', null,
            React.createElement('h2', { className: 'dsh-token-stats__title' }, t('title')),
            React.createElement('p', { className: 'dsh-token-stats__sub' }, t('subtitle')),
          ),
          React.createElement('button', {
            type: 'button',
            className: 'dsh-token-stats__refresh',
            onClick: () => setRefreshToken((value) => value + 1),
          }, t('refresh')),
        ),
        React.createElement(SummaryCards, { summary: state.summary, t }),
        React.createElement('div', { className: 'dsh-token-stats__toolbar' },
          React.createElement('div', { className: 'dsh-token-stats__seg' },
            GRANULARITYS.map((item) => React.createElement('button', {
              key: item,
              type: 'button',
              'data-active': granularity === item ? 'true' : 'false',
              onClick: () => setGranularity(item),
            }, t(item))),
          ),
        ),
        state.loading && !state.error
          ? React.createElement('div', { className: 'dsh-token-stats__note' }, t('loading'))
          : state.error
            ? React.createElement('div', { className: 'dsh-token-stats__error' }, t('error'), ': ', state.error)
            : !hasPoints
              ? React.createElement('div', { className: 'dsh-token-stats__note' }, t('empty'))
              : React.createElement(React.Fragment, null,
                React.createElement(LineChart, { points, t }),
                points.some((point) => point.partial) ? React.createElement('div', { className: 'dsh-token-stats__note' }, '* ', t('partial')) : null,
              ),
        React.createElement(BreakdownTable, { rows: state.breakdown?.rows, t }),
        state.summary !== null && state.summary !== undefined
          ? React.createElement('div', { className: 'dsh-token-stats__note' },
            t('timezone'), ': ', state.summary.timeZone ?? '—', ' · ',
            t('generatedAt'), ': ', new Date(state.summary.generatedAt ?? Date.now()).toLocaleString())
          : null,
      )
    }

    const inject = ['slots', 'locale']

    function apply(ctx) {
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-token-stats'
      style.dataset.pluginCss = 'dsh-token-stats/token-stats.css'
      style.textContent = css
      document.head.appendChild(style)
      ctx.effect(() => () => style.remove(), 'dsh-token-stats: styles')

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-token-stats: locale')
      const t = ctx.locale.bind(NS)

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'token-stats',
        order: 20,
        label: () => t('nav'),
        locale: NS,
      }, TokenStatsPage))
    }

    return { inject, apply }
  },
})
