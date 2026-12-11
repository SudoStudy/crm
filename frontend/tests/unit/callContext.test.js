import { describe, it, expect } from 'vitest'
import { callContextRows, formatDay, formatDuration } from '@/utils/callContext'

const now = new Date(2026, 11, 11, 10, 0)

describe('call popup lead card', () => {
  it('labels the next action relative to today', () => {
    expect(formatDay('2026-12-11', now)).toMatch(/\(today\)$/)
    expect(formatDay('2026-12-12', now)).toMatch(/\(tomorrow\)$/)
    expect(formatDay('2026-12-01', now)).toMatch(/\(overdue\)$/)
    expect(formatDay('2026-12-20', now)).not.toMatch(/\(/)
    expect(formatDay('2026-12-10 09:00:00', now, false)).toMatch(
      /\(yesterday\)$/,
    )
    expect(formatDay('2026-12-01', now, false)).not.toMatch(/\(/)
    expect(formatDay(null, now)).toBe('')
    expect(formatDay('nonsense', now)).toBe('')
  })

  it('formats call durations', () => {
    expect(formatDuration(95)).toBe('1m 35s')
    expect(formatDuration(42)).toBe('42s')
    expect(formatDuration(0)).toBe('')
  })

  it('lists only the details that exist', () => {
    const rows = callContextRows(
      {
        record: {
          owner: 'nimra@sudostudy.com',
          owner_name: 'Nimra Nasir',
          next_step: 'Send demo papers',
          next_action_date: null,
        },
        last_call: {
          creation: '2026-12-10 14:00:00',
          type: 'Outgoing',
          status: 'Completed',
          duration: 95,
        },
        last_note: { title: 'Head of science', text: 'Wants a demo' },
      },
      (text) => text,
      now,
    )
    expect(rows.map((row) => row.label)).toEqual([
      'Owner',
      'Next step',
      'Last call',
      'Last note',
    ])
    expect(rows[0].value).toBe('Nimra Nasir')
    expect(rows[2].value).toMatch(
      /\(yesterday\) · Outgoing · Completed · 1m 35s$/,
    )
    expect(rows[3].value).toBe('Head of science: Wants a demo')
  })

  it('has no rows without a record', () => {
    expect(callContextRows({ number: '+1', record: null })).toEqual([])
  })
})
