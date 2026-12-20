import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { clock, transcriptTurns } from '@/utils/aiCall'

const mocks = vi.hoisted(() => ({ call: null, socket: {} }))

vi.mock('@/stores/global', () => ({
  globalStore: () => ({
    $socket: {
      on: (event, handler) => (mocks.socket[event] = handler),
      off: (event) => delete mocks.socket[event],
    },
  }),
}))
vi.mock('frappe-ui', () => ({
  call: (...args) => mocks.call(...args),
  toast: { error() {} },
  createResource: () => ({ fetch() {} }),
  Dialog: defineComponent({
    props: ['open', 'title'],
    setup:
      (props, { slots }) =>
      () =>
        props.open ? h('div', { role: 'dialog' }, slots.default()) : null,
  }),
  ErrorMessage: defineComponent({
    props: ['message'],
    setup: (props) => () => h('p', { class: 'error' }, props.message),
  }),
  FormControl: defineComponent({
    props: ['modelValue', 'label'],
    setup: (props) => () =>
      h('label', `${props.label}=${props.modelValue ?? ''}`),
  }),
  LoadingIndicator: { render: () => h('i') },
}))

const { default: AICallUI } = await import(
  '@/components/Telephony/AICallUI.vue'
)
const { activeAICall, aiCallTarget, openAICall } = await import(
  '@/composables/aiCall'
)

const OPTIONS = {
  school: 'Alpha School',
  contact: 'Jo Head',
  running: null,
  numbers: [
    { label: 'Mobile', number: '0207', display: '0207', valid: false },
    {
      label: 'Phone',
      number: '+442079460123',
      display: '+44 20 7946 0123',
      valid: true,
      local_time: 'Mon 10:00',
    },
  ],
}
const CALL = {
  name: 'C1',
  doctype: 'CRM Lead',
  docname: 'LEAD-1',
  school: 'Alpha School',
  status: 'Queued',
  live: true,
  elapsed: 0,
  transcript: '',
}

let app, host
const flush = async () => {
  for (let i = 0; i < 6; i++) await nextTick()
}
const button = (text) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent.includes(text))

beforeEach(async () => {
  mocks.call = vi.fn(async (method) => {
    if (method.endsWith('get_call_options')) return OPTIONS
    if (method.endsWith('start_call')) return CALL
    if (method.endsWith('end_call')) return CALL
    return null
  })
  activeAICall.value = aiCallTarget.value = null
  host = document.createElement('div')
  app = createApp(AICallUI)
  app.config.globalProperties.__ = globalThis.__ = (text, args = []) =>
    text.replace(/\{(\d)\}/g, (_, i) => args[i])
  app.component(
    'Button',
    defineComponent({
      props: ['label', 'disabled', 'type', 'loading'],
      setup: (props) => () =>
        h(
          'button',
          { disabled: props.disabled, type: props.type || 'button' },
          props.label,
        ),
    }),
  )
  app.component('RouterLink', {
    render() {
      return h('a', this.$slots.default())
    },
  })
  app.mount(host)
  await flush()
})
afterEach(() => app.unmount())

describe('AI call panel', () => {
  it('starts a call to the first dialable number and follows it live', async () => {
    openAICall('CRM Lead', 'LEAD-1')
    await flush()
    expect(host.textContent).toContain('Number=+442079460123')
    expect(host.textContent).toContain('Ask for=Jo Head')
    expect(host.textContent).toContain('Local time there: Mon 10:00')

    host.querySelector('form').dispatchEvent(new Event('submit'))
    await flush()
    expect(mocks.call).toHaveBeenCalledWith(
      'crm.integrations.ai_calling.api.start_call',
      {
        doctype: 'CRM Lead',
        docname: 'LEAD-1',
        number: '+442079460123',
        contact: 'Jo Head',
        instructions: '',
      },
    )
    expect(host.querySelector('[role=dialog]')).toBeNull()
    expect(host.textContent).toContain('Dialling…')

    mocks.socket.crm_ai_call({
      ...CALL,
      status: 'In Progress',
      elapsed: 65,
      transcript: 'assistant: Hi, it is Amy.\nrecipient: Hello',
    })
    await flush()
    expect(host.textContent).toContain('On the call')
    expect(host.textContent).toContain('1:05')
    expect(host.textContent).toContain('Hi, it is Amy.')
    expect(button('End call').disabled).toBe(false)

    const done = { ...CALL, status: 'Completed', live: false, duration: 70 }
    const scrollTo = vi.fn()
    host.querySelector('.overflow-y-auto').scrollTo = scrollTo
    mocks.socket.crm_ai_call({ ...done, summary: 'Email taken' })
    await flush()
    expect(host.textContent).toContain('Email taken')
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0 })
    expect(button('End call')).toBeUndefined()
  })

  it('ignores late progress and updates about other calls', async () => {
    activeAICall.value = { ...CALL, status: 'Completed', live: false }
    mocks.socket.crm_ai_call({ ...CALL, status: 'In Progress' })
    expect(activeAICall.value.status).toBe('Completed')

    activeAICall.value = CALL
    mocks.socket.crm_ai_call({ ...CALL, name: 'C2' })
    expect(activeAICall.value.name).toBe('C1')
  })

  it('keeps the dialog open and shows why a call could not start', async () => {
    openAICall('CRM Lead', 'LEAD-1')
    await flush()
    mocks.call = vi.fn(async () => {
      throw { messages: ['The team has used all 50 AI calls for today.'] }
    })
    host.querySelector('form').dispatchEvent(new Event('submit'))
    await flush()
    expect(host.querySelector('[role=dialog]')).not.toBeNull()
    expect(host.textContent).toContain('used all 50 AI calls')
    expect(activeAICall.value).toBeNull()
  })
})

describe('AI call helpers', () => {
  it('groups the transcript into turns', () => {
    expect(
      transcriptTurns(
        'assistant: Hi\nstill me\nrecipient: Hello\n\nrecipient: there\nassistant:',
      ),
    ).toEqual([
      { speaker: 'assistant', text: 'Hi still me' },
      { speaker: 'recipient', text: 'Hello there' },
    ])
    expect(transcriptTurns(null)).toEqual([])
  })

  it('formats the timer', () => {
    expect([clock(0), clock(65.9), clock(undefined)]).toEqual([
      '0:00',
      '1:05',
      '0:00',
    ])
  })
})
