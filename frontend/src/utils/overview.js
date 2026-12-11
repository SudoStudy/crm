// Pure helpers for the Overview page (Activity tab). Kept free of Vue so they
// can be unit-tested directly.

export const TABS = ['activity', 'pipeline', 'costs']
export const GRANULARITIES = ['day', 'week', 'month']
export const RANGE_PRESETS = [
  { value: '24h', label: 'Last 24 hours' },
  { value: '3d', label: 'Last 3 days' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'month', label: 'This month' },
  { value: '3m', label: 'Last 3 months' },
  { value: 'custom', label: 'Custom' },
]
export const MAX_RANGE_DAYS = 731
// Rolling presets: counted from exactly N hours ago, not from midnight.
export const ROLLING_HOURS = { '24h': 24, '3d': 72 }

// Colors are frappe-ui theme CSS variables (step 7 reads well on light and
// dark surfaces); they switch with the theme.
export const METRICS = [
  {
    key: 'emails_sent',
    label: 'Emails sent',
    short: 'Emails',
    help: 'Real emails sent from a lead or deal (not comments or notes). Credited to the sender.',
    color: '--ink-blue-7',
  },
  {
    key: 'replies_received',
    label: 'Email replies',
    short: 'Replies',
    help: 'Emails a lead or contact sent back on a lead or deal. Excludes our own emails, bounces and out-of-office auto-replies. Credited to the lead or deal owner.',
    color: '--ink-green-7',
  },
  {
    key: 'lead_emails_added',
    label: 'New lead emails',
    short: 'Lead emails',
    help: 'Leads that got an email address: new leads created with an email (credited to the lead owner) plus existing leads whose email went from empty to filled in (credited to whoever added it). Each lead counts once.',
    color: '--ink-violet-7',
  },
  {
    key: 'calls_made',
    label: 'Calls made',
    short: 'Calls',
    help: 'Outgoing calls logged in the CRM, credited to the caller.',
    color: '--ink-amber-7',
  },
  {
    key: 'calls_connected',
    label: 'Calls connected',
    short: 'Connected',
    help: 'Outgoing calls that were answered (status Completed or any talk time).',
    color: '--ink-teal-7',
  },
  {
    key: 'talk_time',
    label: 'Talk time',
    short: 'Talk time',
    help: 'Total duration of outgoing calls.',
    color: '--ink-pink-7',
    duration: true,
  },
  {
    key: 'leads_moved_forward',
    label: 'Leads moved forward',
    short: 'Moved forward',
    help: 'Status changes on leads and deals made by this person. Moves to a Lost status are not counted.',
    color: '--ink-gray-7',
  },
]
export const METRIC_KEYS = METRICS.map((metric) => metric.key)
export const DEFAULT_CHART_METRICS = ['emails_sent', 'calls_made']

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

export function parseDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return null
  const date = new Date(value + 'T00:00:00Z')
  return Number.isNaN(date.getTime()) || isoDate(date) !== value ? null : date
}

export function isoDate(date) {
  return date.toISOString().slice(0, 10)
}

export function addDays(value, days) {
  const date = parseDate(value)
  date.setUTCDate(date.getUTCDate() + days)
  return isoDate(date)
}

export function daysBetween(from, to) {
  return Math.round((parseDate(to) - parseDate(from)) / 86400000) + 1
}

/** Inclusive from/to dates for a preset, anchored on the site's "today". */
export function resolveRange(preset, today, from, to) {
  if (preset === '24h') return { from: addDays(today, -1), to: today }
  if (preset === '3d') return { from: addDays(today, -3), to: today }
  if (preset === '30d') return { from: addDays(today, -29), to: today }
  if (preset === 'month') return { from: today.slice(0, 8) + '01', to: today }
  if (preset === '3m') {
    const date = parseDate(today)
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() - 2)
    return { from: isoDate(date), to: today }
  }
  if (preset === 'custom' && parseDate(from) && parseDate(to)) {
    const [start, end] = from <= to ? [from, to] : [to, from]
    return daysBetween(start, end) > MAX_RANGE_DAYS
      ? { from: addDays(end, -(MAX_RANGE_DAYS - 1)), to: end }
      : { from: start, to: end }
  }
  return { from: addDays(today, -6), to: today }
}

export function defaultGranularity(from, to) {
  const days = daysBetween(from, to)
  return days <= 31 ? 'day' : days <= 120 ? 'week' : 'month'
}

/** Normalizes Activity tab URL state; reps are always locked to themselves. */
export function normalizeOverviewQuery(query, context) {
  const tab = TABS.includes(query.tab) ? query.tab : 'activity'
  const range = RANGE_PRESETS.some((preset) => preset.value === query.range)
    ? query.range
    : '30d'
  const { from, to } = resolveRange(range, context.today, query.from, query.to)
  const granularity = GRANULARITIES.includes(query.grain)
    ? query.grain
    : defaultGranularity(from, to)
  const users = (context.users || []).map((user) => user.name)
  const rep = context.manager
    ? users.includes(query.rep)
      ? query.rep
      : 'all'
    : context.user
  const requested = String(query.chart || '')
    .split(',')
    .filter((key) => METRIC_KEYS.includes(key))
  return {
    tab,
    range,
    hours: ROLLING_HOURS[range] || null,
    from,
    to,
    granularity,
    rep,
    chart: requested.length ? requested : DEFAULT_CHART_METRICS,
  }
}

export function formatCount(value) {
  return new Intl.NumberFormat('en-US').format(Number(value) || 0)
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes) return `${minutes}m`
  return `${total % 60}s`
}

export function formatMetric(key, value) {
  return key === 'talk_time' ? formatDuration(value) : formatCount(value)
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

export function bucketLabel(bucket, granularity) {
  const date = parseDate(bucket)
  if (!date) return bucket
  const month = MONTHS[date.getUTCMonth()]
  if (granularity === 'month') return `${month} ${date.getUTCFullYear()}`
  if (granularity === 'week') return `Wk of ${month} ${date.getUTCDate()}`
  return `${month} ${date.getUTCDate()}`
}

export function rangeLabel(from, to) {
  const fmt = (value) => {
    const date = parseDate(value)
    return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`
  }
  return from === to ? fmt(from) : `${fmt(from)} – ${fmt(to)}`
}

export function sortRows(rows, key, direction = 'desc') {
  const sign = direction === 'asc' ? 1 : -1
  return [...(rows || [])].sort((a, b) => {
    const left = a[key]
    const right = b[key]
    const order =
      typeof left === 'number' || typeof right === 'number'
        ? (Number(left) || 0) - (Number(right) || 0)
        : String(left || '').localeCompare(String(right || ''))
    return (
      order * sign ||
      String(a.full_name || a.user).localeCompare(String(b.full_name || b.user))
    )
  })
}

function seriesName(metric) {
  return metric.duration ? 'Talk time (min)' : metric.label
}

/**
 * frappe-ui AxisChart config. Talk time is plotted in minutes on a second axis
 * so it does not flatten the count series.
 */
export function chartConfig(buckets, metrics, granularity, colors = {}) {
  const selected = METRICS.filter((metric) => metrics.includes(metric.key))
  const hasDuration = selected.some((metric) => metric.duration)
  const hasCounts = selected.some((metric) => !metric.duration)
  const data = (buckets || []).map((bucket) => {
    const row = { period: bucketLabel(bucket.bucket, granularity) }
    for (const metric of selected)
      row[seriesName(metric)] = metric.duration
        ? Math.round((Number(bucket[metric.key]) || 0) / 6) / 10
        : Number(bucket[metric.key]) || 0
    return row
  })
  return {
    data,
    title: '',
    colors: selected.map((metric) => colors[metric.key]).filter(Boolean),
    xAxis: { key: 'period', type: 'category' },
    yAxis: { title: hasCounts ? 'Count' : 'Minutes', yMin: 0 },
    ...(hasDuration && hasCounts
      ? { y2Axis: { title: 'Talk time (min)', yMin: 0 } }
      : {}),
    series: selected.map((metric) => ({
      name: seriesName(metric),
      type: 'line',
      showDataPoints: data.length <= 45,
      ...(metric.duration && hasCounts ? { axis: 'y2' } : {}),
      ...(colors[metric.key] ? { color: colors[metric.key] } : {}),
    })),
  }
}
