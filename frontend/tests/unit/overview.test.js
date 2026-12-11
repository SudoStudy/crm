import { describe, it, expect } from 'vitest'
import {
  bucketLabel,
  chartConfig,
  defaultGranularity,
  formatDuration,
  formatMetric,
  normalizeOverviewQuery,
  rangeLabel,
  resolveRange,
  sortRows,
} from '@/utils/overview'

const today = '2026-12-09'
const rep = {
  user: 'rep@example.com',
  manager: false,
  today,
  users: [{ name: 'rep@example.com' }],
}
const manager = {
  ...rep,
  user: 'boss@example.com',
  manager: true,
  users: [{ name: 'rep@example.com' }, { name: 'boss@example.com' }],
}

describe('resolveRange', () => {
  it.each([
    ['24h', '2026-12-08'],
    ['3d', '2026-12-06'],
    ['7d', '2026-12-03'],
    ['30d', '2026-11-10'],
    ['month', '2026-12-01'],
    ['3m', '2026-10-01'],
    ['bogus', '2026-12-03'],
  ])('%s starts on %s and ends today', (preset, from) => {
    expect(resolveRange(preset, today)).toEqual({ from, to: today })
  })

  it('marks only the rolling presets with hours', () => {
    const context = { today, user: 'rep@example.com', manager: false }
    expect(normalizeOverviewQuery({ range: '24h' }, context).hours).toBe(24)
    expect(normalizeOverviewQuery({ range: '3d' }, context).hours).toBe(72)
    expect(normalizeOverviewQuery({ range: '7d' }, context).hours).toBeNull()
  })

  it('handles month and year boundaries for 3 months', () => {
    expect(resolveRange('3m', '2026-01-31').from).toBe('2025-11-01')
    expect(resolveRange('30d', '2026-03-01').from).toBe('2026-01-31')
  })

  it('orders, validates and caps custom ranges', () => {
    expect(resolveRange('custom', today, '2026-11-20', '2026-11-01')).toEqual({
      from: '2026-11-01',
      to: '2026-11-20',
    })
    expect(resolveRange('custom', today, '2026-02-30', '2026-11-01')).toEqual(
      resolveRange('7d', today),
    )
    expect(resolveRange('custom', today, '2020-01-01', '2026-12-09')).toEqual({
      from: '2024-12-09',
      to: '2026-12-09',
    })
  })
})

describe('normalizeOverviewQuery', () => {
  it('defaults to the Activity tab, last 30 days by day, and the main metrics', () => {
    expect(normalizeOverviewQuery({}, rep)).toEqual({
      tab: 'activity',
      range: '30d',
      hours: null,
      from: '2026-11-10',
      to: today,
      granularity: 'day',
      rep: 'rep@example.com',
      chart: ['emails_sent', 'calls_made'],
    })
  })

  it('locks reps to themselves; managers default to everyone', () => {
    expect(normalizeOverviewQuery({ rep: 'boss@example.com' }, rep).rep).toBe(
      'rep@example.com',
    )
    expect(normalizeOverviewQuery({}, manager).rep).toBe('all')
    expect(
      normalizeOverviewQuery({ rep: 'rep@example.com' }, manager).rep,
    ).toBe('rep@example.com')
    expect(normalizeOverviewQuery({ rep: 'nobody' }, manager).rep).toBe('all')
  })

  it('keeps valid tab, grain and chart choices and drops invalid ones', () => {
    const state = normalizeOverviewQuery(
      { tab: 'costs', range: '3m', chart: 'talk_time,nope', grain: 'hour' },
      rep,
    )
    expect(state.tab).toBe('costs')
    expect(state.granularity).toBe('week')
    expect(state.chart).toEqual(['talk_time'])
    expect(normalizeOverviewQuery({ grain: 'month' }, rep).granularity).toBe(
      'month',
    )
  })
})

describe('formatting', () => {
  it('formats talk time', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(59)).toBe('59s')
    expect(formatDuration(125)).toBe('2m')
    expect(formatDuration(3725)).toBe('1h 02m')
    expect(formatDuration(null)).toBe('0s')
    expect(formatMetric('talk_time', 3600)).toBe('1h 00m')
    expect(formatMetric('emails_sent', 12345)).toBe('12,345')
  })

  it('labels buckets and ranges', () => {
    expect(bucketLabel('2026-12-07', 'day')).toBe('Dec 7')
    expect(bucketLabel('2026-12-07', 'week')).toBe('Wk of Dec 7')
    expect(bucketLabel('2026-12-01', 'month')).toBe('Dec 2026')
    expect(rangeLabel('2026-11-10', today)).toBe('Nov 10, 2026 – Dec 9, 2026')
    expect(rangeLabel(today, today)).toBe('Dec 9, 2026')
  })

  it('picks a sensible default grain for the range length', () => {
    expect(defaultGranularity('2026-11-09', today)).toBe('day')
    expect(defaultGranularity('2026-09-01', today)).toBe('week')
    expect(defaultGranularity('2026-01-01', today)).toBe('month')
  })
})

describe('sortRows', () => {
  const rows = [
    { user: 'b', full_name: 'Bea', calls_made: 3 },
    { user: 'a', full_name: 'Al', calls_made: 3 },
    { user: 'c', full_name: 'Cy', calls_made: 9 },
  ]
  it('sorts numbers and names with a stable name tiebreak', () => {
    expect(sortRows(rows, 'calls_made').map((r) => r.user)).toEqual([
      'c',
      'a',
      'b',
    ])
    expect(sortRows(rows, 'calls_made', 'asc').map((r) => r.user)).toEqual([
      'a',
      'b',
      'c',
    ])
    expect(sortRows(rows, 'full_name', 'asc').map((r) => r.user)).toEqual([
      'a',
      'b',
      'c',
    ])
    expect(sortRows(null, 'calls_made')).toEqual([])
  })
})

describe('chartConfig', () => {
  const buckets = [
    { bucket: '2026-12-07', emails_sent: 4, calls_made: 1, talk_time: 90 },
    { bucket: '2026-12-08', emails_sent: 0, calls_made: 2, talk_time: 0 },
  ]
  it('maps buckets to labelled series with theme colors', () => {
    const config = chartConfig(buckets, ['emails_sent', 'calls_made'], 'day', {
      emails_sent: 'rgb(1, 2, 3)',
    })
    expect(config.data).toEqual([
      { period: 'Dec 7', 'Emails sent': 4, 'Calls made': 1 },
      { period: 'Dec 8', 'Emails sent': 0, 'Calls made': 2 },
    ])
    expect(config.series.map((s) => s.name)).toEqual([
      'Emails sent',
      'Calls made',
    ])
    expect(config.series[0].color).toBe('rgb(1, 2, 3)')
    expect(config.y2Axis).toBeUndefined()
  })

  it('plots talk time in minutes on a second axis next to counts', () => {
    const config = chartConfig(buckets, ['calls_made', 'talk_time'], 'week')
    expect(config.data[0]).toEqual({
      period: 'Wk of Dec 7',
      'Calls made': 1,
      'Talk time (min)': 1.5,
    })
    expect(config.series[1]).toMatchObject({
      name: 'Talk time (min)',
      axis: 'y2',
    })
    expect(config.y2Axis.title).toBe('Talk time (min)')
    const alone = chartConfig(buckets, ['talk_time'], 'day')
    expect(alone.series[0].axis).toBeUndefined()
    expect(alone.yAxis.title).toBe('Minutes')
  })
})
