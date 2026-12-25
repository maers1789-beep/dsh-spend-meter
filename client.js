/**
 * Web half of the AI spend meter.
 *
 * Adds one compact reading to the composer's left control row, next to the
 * model seat: today's total spend in RUB across DeepSeek and Polza. A click
 * opens a card with the total and the per-service / per-model split, the
 * calendar-week and calendar-month totals, the CBR rate and the routes the
 * meter cannot price. Polza figures are actual charges from its history.
 * The Host refreshes the snapshot in the background and serves it at
 * `/spend-meter/data.json`.
 *
 * @module @local/dsh-spend-meter/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-spend-cny-rub',
  factory (require) {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    /** The browser module table provides React DOM; fall back to inline layout. */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (reactDom !== null && typeof reactDom.createPortal === 'function') {
        createPortal = reactDom.createPortal
      }
    } catch {
      createPortal = null
    }

    const ru = {
      title: 'Расходы на ИИ',
      today: 'Сегодня',
      week: 'Неделя',
      month: 'Месяц',
      windowTitle: { today: 'Сегодня', week: 'За текущую неделю', month: 'За текущий месяц' },
      total: 'Всего',
      models: 'По моделям',
      rate: 'Курс ЦБ',
      updated: 'обновлено',
      warming: 'Расходы: считаю…',
      error: 'Расходы: нет данных',
      empty: 'За этот период расходов нет',
      unpriced: 'Вне оценки',
      calls: 'вызовов',
      close: 'Закрыть',
      estimate: 'DeepSeek — оценка по токенам и официальным тарифам. Польза — фактические списания по API-ключу из её истории генераций.',
      estimateFallback: 'DeepSeek — оценка по токенам и официальным тарифам. Польза — оценка по каталогу: история Пользы сейчас недоступна.',
      polzaStale: 'История Пользы обновлялась последний раз в',
      periodNote: 'Неделя и месяц — календарные; у Пользы они начинаются в 01:00 МСК.',
      tariffTitle: 'Тариф DeepSeek',
      tariffNow: 'сейчас',
      tariffPeak: 'пик',
      tariffOff: 'вне пика',
      tariffUntil: 'до',
      tariffMsk: 'МСК',
      tariffUnit: '¥ за 1 млн',
      tariffHit: 'хит',
      tariffMiss: 'мисс',
      tariffOut: 'вывод',
      tariffNote: 'Пик — пн–пт 04:00–07:00 и 09:00–13:00 МСК (09:00–12:00 и 14:00–18:00 по Пекину); в остальное время и по выходным вдвое дешевле. Праздники КНР не учитываются.',
    }

    const rateFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 })
    const callsFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

    /** Format one money amount with a compact, Russian-style reading. */
    function money (value) {
      const amount = Number(value) || 0
      return new Intl.NumberFormat('ru-RU', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(amount)
    }

    /** Rubles. */
    function rub (value) {
      return `${money(value)} ₽`
    }

    /** Yuan. */
    function yuan (value) {
      return `${money(value)} ¥`
    }

    /** Whole call count. */
    function calls (value) {
      return callsFormat.format(Math.round(Number(value) || 0))
    }

    /** Short model name: catalog names drop the vendor prefix. */
    function shortName (model) {
      const label = typeof model.label === 'string' && model.label !== '' ? model.label : model.model
      const colon = label.indexOf(': ')
      return colon === -1 ? label : label.slice(colon + 2)
    }

    /** The snapshot's DeepSeek tariff metadata, when present. */
    function tariffOf (data) {
      const tariff = data?.tariff
      return tariff !== null && typeof tariff === 'object' ? tariff : undefined
    }

    /** Minutes since midnight from a schedule `HH:MM` value. */
    function minutesOf (value) {
      const [hours, minutes] = String(value ?? '').split(':').map(Number)
      return (Number.isFinite(hours) ? hours : 0) * 60 + (Number.isFinite(minutes) ? minutes : 0)
    }

    /** Whether one instant falls into the tariff metadata's peak windows (Beijing time). */
    function isPeakTariff (tariff, time) {
      const schedule = Array.isArray(tariff?.schedule) ? tariff.schedule : []
      if (schedule.length === 0) return tariff?.active === 'peak'
      const beijing = new Date(time + 8 * 60 * 60 * 1000)
      const weekday = beijing.getUTCDay()
      const minute = beijing.getUTCHours() * 60 + beijing.getUTCMinutes()
      return schedule.some((window) => Array.isArray(window?.weekdays) &&
        window.weekdays.includes(weekday) &&
        minute >= minutesOf(window.from) && minute < minutesOf(window.to))
    }

    /** Current tariff and its next boundary, recomputed from the schedule so a snapshot stays fresh. */
    function tariffState (tariff, time) {
      if (tariff === undefined) return { peak: false, nextChange: 0 }
      if (!Array.isArray(tariff.schedule) || tariff.schedule.length === 0) {
        return { peak: tariff.active === 'peak', nextChange: Number(tariff.nextChange) || 0 }
      }
      const peak = isPeakTariff(tariff, time)
      const start = Math.floor(time / 60_000) * 60_000
      for (let minute = 1; minute <= 7 * 24 * 60; minute += 1) {
        const candidate = start + minute * 60_000
        if (isPeakTariff(tariff, candidate) !== peak) return { peak, nextChange: candidate }
      }
      return { peak, nextChange: 0 }
    }

    /** Moscow (UTC+3, no DST) calendar day number of one instant. */
    function moscowDay (time) {
      return Math.floor((time + 3 * 60 * 60 * 1000) / 86_400_000)
    }

    /** When the tariff flips, in Moscow time: `07:00`, `завтра 09:00` or `пн 09:00`. */
    function nextTariffLabel (tariff, nextChange) {
      const time = Number(nextChange)
      if (!Number.isFinite(time) || time <= 0) return ''
      const options = { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }
      const clock = new Date(time).toLocaleTimeString('ru-RU', options)
      const today = moscowDay(Date.now())
      const day = moscowDay(time)
      if (day === today) return clock
      if (day === today + 1) return `завтра ${clock}`
      return `${new Date(time).toLocaleDateString('ru-RU', { weekday: 'short', timeZone: 'Europe/Moscow' })} ${clock}`
    }

    /** One model's hit / miss / output prices per 1M tokens for the given tariff. */
    function tariffPrices (price, peak) {
      return peak
        ? [price.hitPeak, price.missPeak, price.outPeak]
        : [price.hitOff, price.missOff, price.outOff]
    }

    /** The window total of one snapshot, or a zero stub. */
    function windowOf (data, period) {
      const totals = data.totals ?? {}
      return totals[period] ?? { rub: 0, cny: 0, calls: 0, services: [], unpriced: { calls: 0, routes: [] } }
    }

    /** The full hover text: window totals, service split, rate, unpriced routes. */
    function hoverText (data) {
      const lines = []
      for (const period of ['today', 'week', 'month']) {
        const totals = data.totals?.[period]
        if (totals === undefined) continue
        const cny = totals.cny > 0.005 ? ` · ${yuan(totals.cny)}` : ''
        lines.push(`${ru.windowTitle[period]}: ${rub(totals.rub)}${cny}`)
      }
      for (const service of data.totals?.month?.services ?? []) {
        if (service.calls === 0) continue
        const cny = service.id === 'deepseek' && service.cny > 0.005 ? ` · ${yuan(service.cny)}` : ''
        lines.push(`  ${service.label}: ${rub(service.rub)}${cny}`)
      }
      const rate = data.rates?.cnyRub
      if (rate) lines.push(`${ru.rate}: ${rateFormat.format(Number(rate))} ₽/¥`)
      const tariff = tariffOf(data)
      if (tariff !== undefined) {
        const current = tariffState(tariff, Date.now())
        const next = nextTariffLabel(tariff, current.nextChange)
        lines.push(`${ru.tariffTitle}: ${ru.tariffNow} ${current.peak ? ru.tariffPeak : ru.tariffOff}${next ? ` (${ru.tariffUntil} ${next} ${ru.tariffMsk})` : ''}`)
      }
      const unpriced = data.untracked
      if (unpriced !== undefined && unpriced.calls > 0) {
        const routes = (unpriced.routes ?? []).slice(0, 3).map((entry) => entry.route).join(', ')
        lines.push(`${ru.unpriced}: ${calls(unpriced.calls)} ${ru.calls}${routes ? ' — ' + routes : ''}`)
      }
      return lines.join('\n')
    }

    const styles = {
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '0 6px',
        borderRadius: '6px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        lineHeight: '20px',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: 'pointer',
      },
      card: {
        position: 'fixed',
        zIndex: 1200,
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '12px 14px',
        background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
        color: 'var(--dsw-alias-label-primary, #1a1a1a)',
        border: '1px solid var(--dsw-alias-border-l2, rgba(0,0,0,.12))',
        borderRadius: '10px',
        boxShadow: '0 12px 32px rgba(0, 0, 0, .18)',
        fontSize: '13px',
        lineHeight: '18px',
        overflowY: 'auto',
      },
      header: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      title: { fontWeight: 600, fontSize: '14px', flex: 1 },
      dim: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px' },
      close: {
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '18px',
        lineHeight: '18px',
        padding: '0 2px',
        marginLeft: 'auto',
      },
      segmented: { display: 'flex', gap: '2px', padding: '2px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))' },
      segment: { flex: 1, border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', font: 'inherit', fontSize: '12px', padding: '4px 0', borderRadius: '6px' },
      segmentActive: { background: 'var(--dsw-alias-bg-layer-1, #fff)', color: 'var(--dsw-alias-label-primary)', boxShadow: '0 1px 2px rgba(0,0,0,.12)' },
      totalRow: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      totalLabel: { color: 'var(--dsw-alias-label-secondary)' },
      totalValue: { marginLeft: 'auto', fontWeight: 600, fontSize: '17px', fontVariantNumeric: 'tabular-nums' },
      serviceRow: { display: 'flex', alignItems: 'baseline', gap: '8px', paddingLeft: '2px' },
      serviceLabel: { color: 'var(--dsw-alias-label-secondary)' },
      serviceValue: { marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' },
      serviceNote: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', fontVariantNumeric: 'tabular-nums' },
      divider: { height: '1px', background: 'var(--dsw-alias-border-l1, rgba(0,0,0,.08))' },
      groupTitle: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', textTransform: 'uppercase', letterSpacing: '.04em', marginTop: '2px' },
      modelRow: { display: 'flex', alignItems: 'baseline', gap: '8px' },
      modelName: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      modelCalls: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', fontVariantNumeric: 'tabular-nums' },
      modelValue: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      tariffGrid: {
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) auto auto auto',
        columnGap: '8px',
        alignItems: 'baseline',
      },
      tariffValue: { fontVariantNumeric: 'tabular-nums', textAlign: 'right', whiteSpace: 'nowrap' },
      footerRow: { display: 'flex', alignItems: 'baseline', gap: '6px' },
      note: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', lineHeight: '15px' },
    }

    /** One compact spend reading in the composer control row. */
    function SpendReading () {
      const [state, setState] = useState({ status: 'loading' })
      const [, setTick] = useState(0)
      const [open, setOpen] = useState(false)
      const [period, setPeriod] = useState('today')
      const [position, setPosition] = useState(null)
      const anchorRef = useRef(null)
      const cardRef = useRef(null)

      useEffect(() => {
        let alive = true
        let timer
        async function load () {
          try {
            const response = await fetch('/spend-meter/data.json', { cache: 'no-store' })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const data = await response.json()
            if (alive) setState({ status: 'ready', data })
          } catch {
            if (alive) setState({ status: 'error' })
          }
        }
        void load()
        timer = setInterval(load, 60_000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      useEffect(() => {
        const timer = setInterval(() => setTick((value) => (value + 1) % 1_000_000), 20_000)
        return () => clearInterval(timer)
      }, [])

      useEffect(() => {
        if (!open) {
          setPosition(null)
          return undefined
        }
        const update = () => {
          const anchor = anchorRef.current
          if (anchor === null) return
          const rect = anchor.getBoundingClientRect()
          const width = Math.min(360, Math.max(240, window.innerWidth - 16))
          let left = rect.left
          if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8)
          const bottom = Math.max(8, window.innerHeight - rect.top + 8)
          const maxHeight = Math.max(160, Math.min(window.innerHeight * 0.7, rect.top - 24))
          setPosition({ left, bottom, width, maxHeight })
        }
        update()
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return () => {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (cardRef.current !== null && cardRef.current.contains(event.target)) return
          if (anchorRef.current !== null && anchorRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (state.status !== 'ready' || state.data === undefined) {
        return h('span', { style: styles.pill, 'data-spend-meter': state.status }, state.status === 'error' ? ru.error : ru.warming)
      }
      const data = state.data
      const today = windowOf(data, 'today')
      const polzaActual = data.polza?.source === 'history'
      const toggle = () => setOpen((value) => !value)
      const tariff = tariffOf(data)
      const tariffInfo = tariff !== undefined ? tariffState(tariff, Date.now()) : undefined
      const peak = tariffInfo?.peak === true
      const tariffNext = tariff !== undefined && tariffInfo !== undefined
        ? nextTariffLabel(tariff, tariffInfo.nextChange)
        : ''

      const pill = h('span', {
        style: styles.pill,
        ref: anchorRef,
        className: 'dsh-spend-meter-pill',
        role: 'button',
        tabIndex: 0,
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        title: hoverText(data),
        'data-spend-meter': 'ready',
        onClick: toggle,
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggle()
          }
        },
      },
      h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, ru.today),
      h('span', null, rub(today.rub)),
      tariff !== undefined
        ? h('span', {
          style: {
            color: peak ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)',
            fontSize: '11px',
            lineHeight: '11px',
          },
        }, `· ${peak ? ru.tariffPeak : ru.tariffOff}`)
        : null,
      h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '9px', lineHeight: '9px' } }, '▾'))

      const styleTag = h('style', { key: 'spend-meter-style' },
        '.dsh-spend-meter-pill:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(0,0,0,.06))}' +
        '.dsh-spend-meter-pill:focus-visible{outline:2px solid var(--dsw-focus-ring-color, #6ea8fe);outline-offset:1px}')

      if (!open || position === null) return h(React.Fragment, null, styleTag, pill)

      const totals = windowOf(data, period)
      const services = totals.services ?? []
      const unpriced = totals.unpriced ?? data.untracked ?? { calls: 0, routes: [] }
      const updatedAt = data.generatedAt > 0
        ? new Date(data.generatedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
        : ''
      const rate = data.rates?.cnyRub
      const segments = ['today', 'week', 'month'].map((key) => h('button', {
        key,
        type: 'button',
        style: period === key ? { ...styles.segment, ...styles.segmentActive } : styles.segment,
        onClick: () => setPeriod(key),
      }, ru[key]))

      const body = [
        h('div', { style: styles.header, key: 'header' },
          h('span', { style: styles.title }, ru.title),
          updatedAt !== '' ? h('span', { style: styles.dim }, `${ru.updated} ${updatedAt}`) : null,
          h('button', { type: 'button', style: styles.close, 'aria-label': ru.close, onClick: () => setOpen(false) }, '×')),
        h('div', { style: styles.segmented, key: 'segments' }, segments),
        h('div', { key: 'total', style: { display: 'flex', flexDirection: 'column', gap: '0' } },
          h('div', { style: styles.totalRow },
            h('span', { style: styles.totalLabel }, ru.total),
            h('span', { style: styles.totalValue }, rub(totals.rub))),
          totals.cny > 0.005
            ? h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, h('span', { style: styles.dim }, `≈ ${yuan(totals.cny)}`))
            : null),
      ]

      if (services.length > 0) {
        body.push(h('div', { key: 'services', style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, services.map((service) => h('div', { key: service.id, style: styles.serviceRow },
          h('span', { style: styles.serviceLabel }, service.label),
          h('span', { style: styles.serviceValue }, rub(service.rub)),
          service.id === 'deepseek' && service.cny > 0.005
            ? h('span', { style: styles.serviceNote }, yuan(service.cny))
            : h('span', { style: styles.serviceNote }, `${calls(service.calls)} ${ru.calls}`)))))
        body.push(h('div', { key: 'divider', style: styles.divider }))
        const groups = []
        for (const service of services) {
          if (service.models === undefined || service.models.length === 0) continue
          groups.push(h('div', { key: `group-${service.id}`, style: styles.groupTitle }, service.label))
          for (const model of service.models) {
            groups.push(h('div', { key: `${service.id}/${model.provider}/${model.model}`, style: styles.modelRow },
              h('span', { style: styles.modelName, title: `${model.provider}/${model.model}${model.label ? ' — ' + model.label : ''}` }, shortName(model)),
              h('span', { style: styles.modelCalls }, `${calls(model.calls)}×`),
              h('span', { style: styles.modelValue, title: model.cny > 0.005 ? yuan(model.cny) : '' }, rub(model.rub))))
          }
        }
        body.push(h('div', { key: 'models', style: { display: 'flex', flexDirection: 'column', gap: '2px' } }, [
          h('div', { key: 'models-title', style: styles.groupTitle }, ru.models),
          ...groups,
        ]))
      } else if (totals.rub <= 0.005) {
        body.push(h('div', { key: 'empty', style: styles.note }, ru.empty))
      }

      if (tariff !== undefined) {
        const entries = Object.entries(tariff.models ?? {})
        if (entries.length > 0) {
          const matrix = entries.flatMap(([model, price]) => [
            h('div', { key: `tariff-${model}-now`, style: styles.tariffGrid },
              h('span', { style: styles.modelName, title: model }, model),
              ...tariffPrices(price, peak).map((value, index) => h('span', { key: index, style: styles.tariffValue }, yuan(value)))),
            h('div', { key: `tariff-${model}-alt`, style: { ...styles.tariffGrid, ...styles.dim } },
              h('span', { style: styles.modelName }, !peak ? ru.tariffPeak : ru.tariffOff),
              ...tariffPrices(price, !peak).map((value, index) => h('span', { key: index, style: styles.tariffValue }, yuan(value)))),
          ])
          body.push(h('div', { key: 'tariff-divider', style: styles.divider }))
          body.push(h('div', { key: 'tariff', style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { key: 'tariff-title', style: styles.groupTitle }, `${ru.tariffTitle} · ${peak ? ru.tariffPeak : ru.tariffOff}${tariffNext ? ` · ${ru.tariffUntil} ${tariffNext} ${ru.tariffMsk}` : ''}`),
            h('div', { key: 'tariff-head', style: { ...styles.tariffGrid, ...styles.dim } },
              h('span', null, ru.tariffUnit),
              h('span', { style: styles.tariffValue }, ru.tariffHit),
              h('span', { style: styles.tariffValue }, ru.tariffMiss),
              h('span', { style: styles.tariffValue }, ru.tariffOut)),
            ...matrix,
            h('div', { key: 'tariff-note', style: styles.note }, ru.tariffNote)))
        }
      }

      if (unpriced.calls > 0) {
        const routes = (unpriced.routes ?? []).slice(0, 3).map((entry) => entry.route).join(', ')
        body.push(h('div', { key: 'unpriced', style: styles.note }, `${ru.unpriced}: ${calls(unpriced.calls)} ${ru.calls}${routes ? ' — ' + routes : ''}`))
      }

      body.push(h('div', { key: 'footer', style: styles.footerRow },
        h('span', { style: styles.note }, rate
          ? `${ru.rate}: ${rateFormat.format(Number(rate))} ₽/¥${data.rates?.cnyRubDate ? ' · ' + data.rates.cnyRubDate : ''}`
          : ru.estimate)))
      body.push(h('div', { key: 'estimate', style: styles.note }, polzaActual ? ru.estimate : ru.estimateFallback))
      body.push(h('div', { key: 'period-note', style: styles.note }, ru.periodNote))
      if (polzaActual && data.polza?.stale === true) {
        const lastSync = Number(data.polza.syncedAt) > 0
          ? new Date(Number(data.polza.syncedAt)).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
          : ''
        body.push(h('div', { key: 'polza-stale', style: styles.note }, `${ru.polzaStale}${lastSync ? ' ' + lastSync : ''}`))
      }

      const card = h('div', {
        ref: cardRef,
        role: 'dialog',
        'aria-label': ru.title,
        style: { ...styles.card, left: `${position.left}px`, bottom: `${position.bottom}px`, width: `${position.width}px`, maxHeight: `${position.maxHeight}px` },
        'data-spend-meter-card': period,
      }, body)

      return h(React.Fragment, null, styleTag, pill, createPortal !== null ? createPortal(card, document.body) : card)
    }

    return {
      inject: ['slots'],
      apply (ctx) {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'spend-meter',
          order: 0,
        }, SpendReading))
      },
    }
  },
})
