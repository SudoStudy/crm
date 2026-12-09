import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createRouter, createMemoryHistory } from 'vue-router'

const mocks = vi.hoisted(() => ({ call: vi.fn(), metrics: vi.fn() }))
vi.mock('frappe-ui', async () => ({
  Button: (
    await import(
      '../../node_modules/frappe-ui/src/components/Button/Button.vue'
    )
  ).default,
  Dialog: (
    await import(
      '../../node_modules/frappe-ui/src/components/Dialog/Dialog.vue'
    )
  ).default,
  Tooltip: { template: '<span><slot /></span>' },
  AxisChart: {
    props: ['config'],
    template: '<div data-testid="axis-chart">{{ config.series.length }}</div>',
  },
  call: (method, params) =>
    method.endsWith('get_activity_metrics')
      ? mocks.metrics(method, params)
      : mocks.call(method, params),
}))
import Overview from '@/pages/Overview.vue'

const context = {
  user: 'rep@example.com',
  manager: false,
  today: '2026-10-07',
  timezone: 'Asia/Karachi',
  users: [
    { name: 'rep@example.com', full_name: 'Rep' },
    { name: 'other@example.com', full_name: 'Other' },
  ],
}
const summary = {
  period: { start: '2026-10-01', end: '2026-11-01', months: ['2026-10-01'] },
  target: 300,
  actual: 120,
  remaining: 180,
  progress: 40,
  weighted_pipeline: 450,
  coverage: 2.5,
  warnings: [],
  targets: [{ month: '2026-10-01', amount: 300, source: 'monthly' }],
  calling_costs: {
    currency: 'USD',
    confirmed_amount: 0.12,
    known_partial_amount: 0.07,
    pending_calls: 2,
    non_usd_calls: 0,
    complete: false,
    call_count: 3,
  },
  deals: [
    {
      name: 'DEAL-1',
      title: 'Riverside Academy',
      kind: 'won',
      amount: 120,
      weighted: 0,
      expected_mrr: 500,
      probability: 100,
      status: 'Won',
      won_at: '2026-10-05',
    },
  ],
  total: 1,
  page: 1,
  page_size: 20,
}
const activity = {
  days: [
    {
      date: '2026-10-07',
      events: [
        {
          id: 'call-1',
          kind: 'call',
          timestamp: '2026-10-07 10:42:00',
          title: 'Connected',
          details: 'Reached department',
          actor: 'Rep',
          source_doctype: 'CRM Call Log',
          source_name: 'CALL-1',
          parent_doctype: 'CRM Deal',
          parent_name: 'DEAL-1',
        },
      ],
    },
  ],
  page: 1,
  page_size: 50,
  total: 1,
}
const metrics = {
  from_date: '2026-09-08',
  to_date: '2026-10-07',
  granularity: 'day',
  buckets: [
    {
      bucket: '2026-10-06',
      emails_sent: 2,
      replies_received: 1,
      lead_emails_added: 0,
      calls_made: 3,
      calls_connected: 1,
      talk_time: 125,
      leads_moved_forward: 1,
    },
  ],
  totals: {
    emails_sent: 2,
    replies_received: 1,
    lead_emails_added: 0,
    calls_made: 3,
    calls_connected: 1,
    talk_time: 125,
    leads_moved_forward: 1,
  },
}
const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

describe('Overview page', () => {
  let app, root, router, header
  const button = (label) =>
    [...document.querySelectorAll('button')].find(
      (b) =>
        b.textContent.trim() === label ||
        b.getAttribute('aria-label') === label,
    )
  async function mount(query = {}) {
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/overview', name: 'Overview', component: Overview },
        {
          path: '/deals/:dealId',
          name: 'Deal',
          component: { template: '<div />' },
        },
        {
          path: '/leads/:leadId',
          name: 'Lead',
          component: { template: '<div />' },
        },
      ],
    })
    await router.push({ name: 'Overview', query })
    await router.isReady()
    root = document.createElement('div')
    header = document.createElement('div')
    header.id = 'app-header'
    document.body.append(header, root)
    app = createApp(Overview)
    app.use(router)
    app.config.globalProperties.__ = globalThis.__
    app.mount(root)
    await settle()
  }
  async function openFeed() {
    if (router.currentRoute.value.query.tab !== 'activity') {
      button('Activity').click()
      await settle()
    }
    root.querySelector('[aria-controls="performance-activity-body"]').click()
    await settle()
  }
  beforeEach(() => {
    mocks.metrics.mockReset().mockResolvedValue(metrics)
    mocks.call
      .mockReset()
      .mockImplementation((method) =>
        Promise.resolve(
          method.endsWith('get_context')
            ? context
            : method.endsWith('get_activity')
              ? activity
              : summary,
        ),
      )
  })
  afterEach(() => {
    app?.unmount()
    root?.remove()
    header?.remove()
    app = null
  })

  it('renders real summary and linked activity while locking a rep to self', async () => {
    await mount({ salesperson: 'other@example.com', tab: 'pipeline' })
    expect(root.textContent).toContain('Riverside Academy')
    expect(root.textContent).toContain('Expected MRR (USD)')
    expect(root.textContent).not.toContain('Twilio spend')
    const cells = [...root.querySelectorAll('tbody tr td')].map((cell) =>
      cell.textContent.trim(),
    )
    expect(cells).toEqual([
      'Riverside Academy',
      'Won',
      '$500',
      '100%',
      '$120 actual',
      '—',
      '2026-10-05',
      '',
    ])
    expect(root.querySelector('a[href="/deals/DEAL-1"]')).not.toBeNull()
    expect(button('Edit target')).toBeUndefined()
    expect(root.querySelector('[aria-label="Salesperson"]')).toBeNull()
    expect(
      mocks.call.mock.calls.find(([m]) => m.endsWith('get_summary'))[1]
        .salesperson,
    ).toBe(context.user)
    button('Costs').click()
    await settle()
    expect(root.textContent).toContain('Twilio spend')
    expect(root.textContent).toContain('$0.1900')
    expect(root.textContent).toContain('Calls awaiting billing')
    expect(root.textContent).not.toContain('Riverside Academy')
    await openFeed()
    expect(root.querySelector('details').textContent).toContain('CRM Call Log')
    expect(root.querySelector('details').textContent).toContain(
      'Reached department',
    )
  })
  it('persists quarter navigation and does not refetch independent daily activity', async () => {
    await mount({ tab: 'pipeline' })
    mocks.call.mockClear()
    button('Quarter').click()
    await settle()
    expect(router.currentRoute.value.query.period).toBe('quarter')
    button('Next period').click()
    await settle()
    expect(router.currentRoute.value.query.anchor).toBe('2027-01-01')
    expect(
      mocks.call.mock.calls.filter(([m]) => m.endsWith('get_activity')),
    ).toHaveLength(0)
    expect(mocks.call.mock.calls.at(-1)[1]).toMatchObject({
      period: 'quarter',
      anchor: '2027-01-01',
    })
  })

  it('edits owned forecast with zero probability and an explicit closing month', async () => {
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? context
          : m.endsWith('get_activity')
            ? activity
            : {
                ...summary,
                deals: [
                  {
                    ...summary.deals[0],
                    kind: 'pipeline',
                    can_edit_forecast: true,
                    modified: '2026-10-10 12:00:00',
                    expected_close_month: '2026-11-01',
                  },
                ],
              },
      ),
    )
    await mount({ tab: 'pipeline' })
    button('Edit forecast').click()
    await settle()
    for (const [label, value] of [
      ['Expected MRR (USD / month)', '350'],
      ['Probability (%)', '0'],
      ['Expected closing month', '2026-12'],
    ]) {
      const input = document.querySelector(`[aria-label="${label}"]`)
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    button('Save forecast').click()
    await settle()
    expect(mocks.call).toHaveBeenCalledWith(
      'crm.api.performance.update_forecast',
      {
        deal: 'DEAL-1',
        expected_mrr: 350,
        probability: 0,
        closing_month: '2026-12-01',
        modified: '2026-10-10 12:00:00',
      },
    )
  })
  it('discards a late response after a period change', async () => {
    let resolveOld
    mocks.call.mockImplementation((m, p) => {
      if (m.endsWith('get_context')) return Promise.resolve(context)
      if (m.endsWith('get_activity')) return Promise.resolve(activity)
      if (p.anchor === '2026-10-01')
        return new Promise((resolve) => {
          resolveOld = resolve
        })
      return Promise.resolve({ ...summary, actual: 999 })
    })
    await mount({ tab: 'pipeline' })
    button('Next period').click()
    await settle()
    resolveOld({ ...summary, actual: 1 })
    await settle()
    expect(root.querySelector('[data-testid="actual"]').textContent).toBe(
      '$999',
    )
  })

  it('filters activity on the server before pagination and keeps summary independent', async () => {
    await mount()
    await openFeed()
    mocks.call.mockClear()
    const kind = root.querySelector('[aria-label="Activity type"]')
    kind.value = 'call'
    kind.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    expect(router.currentRoute.value.query.kind).toBe('call')
    expect(mocks.call).toHaveBeenCalledWith(
      'crm.api.performance.get_activity',
      {
        salesperson: context.user,
        mode: 'performed_by',
        kind: 'call',
        page: 1,
        page_size: 50,
      },
    )
    expect(
      mocks.call.mock.calls.filter(([m]) => m.endsWith('get_summary')),
    ).toHaveLength(0)
  })

  it('paginates real deals and activity without hiding further records', async () => {
    mocks.call.mockImplementation((m, p) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? context
          : m.endsWith('get_activity')
            ? { ...activity, total: 60, page: p.page }
            : { ...summary, total: 25, page: p.page },
      ),
    )
    await mount({ tab: 'pipeline' })
    button('Next deals').click()
    await settle()
    expect(mocks.call).toHaveBeenCalledWith(
      'crm.api.performance.get_summary',
      expect.objectContaining({ page: 2 }),
    )
    expect(button('Next deals').disabled).toBe(true)
    await openFeed()
    button('Next activity').click()
    await settle()
    expect(mocks.call).toHaveBeenCalledWith(
      'crm.api.performance.get_activity',
      expect.objectContaining({ page: 2 }),
    )
    expect(button('Next activity').disabled).toBe(true)
  })

  it('shows team roster and warnings without allowing edits of an aggregate target', async () => {
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? { ...context, manager: true, team_users: ['rep@example.com'] }
          : m.endsWith('get_activity')
            ? { ...activity, warnings: ['Activity history unavailable.'] }
            : {
                ...summary,
                target: null,
                warnings: ['Monthly targets are missing.'],
              },
      ),
    )
    await mount({ salesperson: 'team', tab: 'pipeline' })
    expect(button('Edit target').disabled).toBe(true)
    expect(root.textContent).toContain('Monthly targets are missing.')
    expect(root.textContent).toContain('Team includes: Rep')
    expect(root.textContent).toContain('Not set')
    await openFeed()
    expect(root.textContent).toContain('Activity history unavailable.')
  })
  it('does not call a zero target met when coverage is undefined', async () => {
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? context
          : m.endsWith('get_activity')
            ? activity
            : {
                ...summary,
                target: 0,
                remaining: 0,
                progress: null,
                coverage: null,
                warnings: [
                  'Target is zero; progress and coverage are not calculated.',
                ],
              },
      ),
    )
    await mount({ tab: 'pipeline' })
    expect(root.textContent).not.toContain('Target met')
    expect(root.textContent).toContain('Target is zero')
  })
  it('shows section errors with a working retry and empty states', async () => {
    mocks.call.mockImplementation((m) =>
      m.endsWith('get_context')
        ? Promise.resolve(context)
        : m.endsWith('get_activity')
          ? Promise.resolve({ ...activity, days: [], total: 0 })
          : Promise.reject(new Error('Service unavailable')),
    )
    await mount({ tab: 'pipeline' })
    expect(root.textContent).toContain('Service unavailable')
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_activity')
          ? activity
          : { ...summary, deals: [], total: 0 },
      ),
    )
    button('Retry summary').click()
    await settle()
    expect(root.textContent).toContain('No contributing deals')
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? context
          : { ...activity, days: [], total: 0 },
      ),
    )
    await openFeed()
    expect(root.textContent).toContain('No recorded activity')
  })
  it('lets managers edit an explicitly selected quarter month and recurring effective month', async () => {
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? { ...context, manager: true }
          : m.endsWith('get_activity')
            ? activity
            : {
                ...summary,
                period: {
                  ...summary.period,
                  months: ['2026-10-01', '2026-11-01', '2026-12-01'],
                },
              },
      ),
    )
    await mount({ period: 'quarter', tab: 'pipeline' })
    button('Edit target').click()
    await settle()
    const month = document.querySelector('[aria-label="Target month"]')
    month.value = '2026-11-01'
    month.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    const amount = document.querySelector(
      '[aria-label="Monthly new MRR target (USD)"]',
    )
    amount.value = '450'
    amount.dispatchEvent(new Event('input', { bubbles: true }))
    const recur = document.querySelector(
      '[aria-label="Repeat for future months"]',
    )
    recur.checked = true
    recur.dispatchEvent(new Event('change', { bubbles: true }))
    await settle()
    expect(document.body.textContent).toContain('November 2026')
    button('Save target').click()
    await settle()
    expect(mocks.call).toHaveBeenCalledWith('crm.api.performance.set_target', {
      salesperson: context.user,
      month: '2026-11-01',
      amount: 450,
      recurring: true,
    })
  })
  it('disables recurrence for a historical month while allowing its explicit target edit', async () => {
    mocks.call.mockImplementation((m) =>
      Promise.resolve(
        m.endsWith('get_context')
          ? { ...context, manager: true }
          : m.endsWith('get_activity')
            ? activity
            : summary,
      ),
    )
    await mount({ anchor: '2026-09-01', tab: 'pipeline' })
    button('Edit target').click()
    await settle()
    expect(
      document.querySelector('[aria-label="Repeat for future months"]')
        .disabled,
    ).toBe(true)
    expect(document.body.textContent).toContain(
      'Recurring targets must start in the current or a future month.',
    )
    expect(button('Save target').disabled).toBe(false)
  })

  describe('Activity tab', () => {
    const managerContext = { ...context, manager: true, team_users: [] }
    const byRep = [
      { user: 'rep@example.com', full_name: 'Rep', ...metrics.totals },
      {
        user: 'other@example.com',
        full_name: 'Other',
        ...metrics.totals,
        emails_sent: 9,
        calls_made: 0,
      },
    ]
    const kpi = (key) =>
      root.querySelector(`[data-testid="kpi-${key}"]`).textContent

    it('is the default tab, locks reps to themselves and loads lazily', async () => {
      await mount()
      expect(mocks.metrics).toHaveBeenCalledTimes(1)
      expect(mocks.metrics.mock.calls[0][1]).toEqual({
        from_date: '2026-09-08',
        to_date: '2026-10-07',
        granularity: 'day',
        salesperson: context.user,
      })
      expect(kpi('emails_sent')).toContain('2')
      expect(kpi('calls_connected')).toContain('2m talk time · 33% of calls')
      expect(root.querySelector('[aria-label="Rep"]')).toBeNull()
      expect(root.textContent).not.toContain('By rep')
      expect(root.querySelector('[data-testid="axis-chart"]').textContent).toBe(
        '2',
      )
      const methods = mocks.call.mock.calls.map(([m]) => m)
      expect(methods.some((m) => m.endsWith('get_summary'))).toBe(false)
      expect(methods.some((m) => m.endsWith('get_activity'))).toBe(false)
    })

    it('refetches for granularity, range and custom dates and toggles chart metrics', async () => {
      await mount()
      button('Week').click()
      await settle()
      expect(router.currentRoute.value.query.grain).toBe('week')
      expect(mocks.metrics.mock.calls.at(-1)[1].granularity).toBe('week')
      const range = root.querySelector('[aria-label="Date range"]')
      range.value = 'month'
      range.dispatchEvent(new Event('change', { bubbles: true }))
      await settle()
      expect(mocks.metrics.mock.calls.at(-1)[1]).toMatchObject({
        from_date: '2026-10-01',
        to_date: '2026-10-07',
        granularity: 'week',
      })
      range.value = 'custom'
      range.dispatchEvent(new Event('change', { bubbles: true }))
      await settle()
      const from = root.querySelector('[aria-label="From date"]')
      from.value = '2026-08-01'
      from.dispatchEvent(new Event('change', { bubbles: true }))
      await settle()
      expect(mocks.metrics.mock.calls.at(-1)[1]).toMatchObject({
        from_date: '2026-08-01',
        to_date: '2026-10-07',
      })
      button('Talk time').click()
      await settle()
      expect(router.currentRoute.value.query.chart).toBe(
        'emails_sent,calls_made,talk_time',
      )
      expect(root.querySelector('[data-testid="axis-chart"]').textContent).toBe(
        '3',
      )
    })

    it('shows managers everyone with a sortable per-rep table that filters on click', async () => {
      mocks.call.mockImplementation((m) =>
        Promise.resolve(
          m.endsWith('get_context')
            ? managerContext
            : m.endsWith('get_activity')
              ? activity
              : summary,
        ),
      )
      mocks.metrics.mockResolvedValue({ ...metrics, by_rep: byRep })
      await mount()
      expect(mocks.metrics.mock.calls[0][1].salesperson).toBe('all')
      const names = () =>
        [...root.querySelectorAll('#overview-reps-body tbody tr')].map((row) =>
          row.cells[0].textContent.trim(),
        )
      expect(names()).toEqual(['Other', 'Rep'])
      const header = (label) =>
        [...root.querySelectorAll('#overview-reps-body th button')].find((b) =>
          b.textContent.trim().startsWith(label),
        )
      header('Calls').click()
      await settle()
      expect(names()).toEqual(['Rep', 'Other'])
      expect(header('Calls').parentElement.getAttribute('aria-sort')).toBe(
        'descending',
      )
      header('Calls').click()
      await settle()
      expect(names()).toEqual(['Other', 'Rep'])
      root.querySelector('#overview-reps-body tbody tr').click()
      await settle()
      expect(router.currentRoute.value.query.rep).toBe('other@example.com')
      expect(mocks.metrics.mock.calls.at(-1)[1].salesperson).toBe(
        'other@example.com',
      )
      expect(root.querySelector('#overview-reps-body')).toBeNull()
      root.querySelector('[aria-controls="performance-activity-body"]').click()
      await settle()
      expect(mocks.call).toHaveBeenCalledWith(
        'crm.api.performance.get_activity',
        expect.objectContaining({ salesperson: 'other@example.com' }),
      )
    })

    it('shows empty, error and retry states', async () => {
      mocks.metrics.mockResolvedValue({
        ...metrics,
        totals: Object.fromEntries(
          Object.keys(metrics.totals).map((key) => [key, 0]),
        ),
      })
      await mount()
      expect(root.textContent).toContain('No activity recorded in this range.')
      expect(root.querySelector('[data-testid="axis-chart"]')).toBeNull()
      app.unmount()
      root.remove()
      header.remove()
      mocks.metrics.mockRejectedValueOnce(new Error('Database busy'))
      await mount({ range: '7d' })
      expect(root.textContent).toContain('Database busy')
      mocks.metrics.mockResolvedValue(metrics)
      button('Retry activity numbers').click()
      await settle()
      expect(kpi('calls_made')).toContain('3')
    })

    it('collapses and expands sections', async () => {
      await mount()
      const toggle = root.querySelector(
        '[aria-controls="overview-totals-body"]',
      )
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      toggle.click()
      await settle()
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(root.querySelector('[data-testid="kpi-emails_sent"]')).toBeNull()
    })
  })
})
