// Pure helpers for the call popup's lead/deal card. Kept free of Vue and stores
// so they can be unit-tested directly.

function parse(value) {
  if (!value) return null
  // Frappe sends naive "YYYY-MM-DD[ HH:MM:SS]" strings in the site timezone.
  const date = new Date(String(value).replace(' ', 'T'))
  return isNaN(date) ? null : date
}

/** ``due``: a next-action date (today/tomorrow/overdue); otherwise a past event. */
export function formatDay(value, now = new Date(), due = true) {
  const date = parse(value)
  if (!date) return ''
  const day = (d) =>
    Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000)
  const diff = day(date) - day(now)
  const label = date.toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  if (diff === 0) return `${label} (today)`
  if (!due) return diff === -1 ? `${label} (yesterday)` : label
  if (diff === 1) return `${label} (tomorrow)`
  if (diff < 0) return `${label} (overdue)`
  return label
}

export function formatDuration(seconds) {
  const total = Math.round(Number(seconds) || 0)
  if (!total) return ''
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return minutes ? `${minutes}m ${rest}s` : `${rest}s`
}

/** Label/value rows for the card; empty values are left out. */
export function callContextRows(context, translate = (text) => text, now) {
  const record = context?.record
  if (!record) return []
  const rows = [
    [translate('Owner'), record.owner_name || record.owner],
    [translate('Next step'), record.next_step],
    [translate('Next action'), formatDay(record.next_action_date, now)],
  ]
  const lastCall = context.last_call
  if (lastCall) {
    const parts = [
      formatDay(lastCall.creation, now, false),
      lastCall.type,
      lastCall.status,
      formatDuration(lastCall.duration),
    ].filter(Boolean)
    rows.push([translate('Last call'), parts.join(' · ')])
  }
  const lastNote = context.last_note
  if (lastNote) {
    const text = [lastNote.title, lastNote.text].filter(Boolean).join(': ')
    rows.push([translate('Last note'), text])
  }
  return rows
    .filter(([, value]) => value)
    .map(([label, value]) => ({ label, value }))
}
