import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'

const mocks = vi.hoisted(() => ({ device: null }))
vi.mock('@twilio/voice-sdk', () => ({
  Device: class {
    constructor() {
      this.handlers = {}
      this.state = 'registering'
      this.isBusy = false
      this.register = vi.fn(async () => {
        this.state = 'registered'
      })
      this.updateToken = vi.fn()
      mocks.device = this
    }
    on(name, fn) {
      this.handlers[name] = fn
    }
    emit(name, ...args) {
      this.handlers[name]?.(...args)
    }
  },
}))
vi.mock('@/composables/doctypeModal', () => ({
  useDoctypeModal: () => ({ showModal() {} }),
}))
vi.mock('frappe-ui/frappe', () => ({
  useTelemetry: () => ({ capture() {} }),
  useOnboarding: () => ({ updateOnboardingStep() {} }),
}))
vi.mock('frappe-ui', () => ({
  Avatar: { render: () => null },
  call: async () => ({ token: 'test-only' }),
  createResource: () => ({ fetch() {} }),
}))
vi.mock('@/components/CountUpTimer.vue', () => ({
  default: defineComponent({
    setup(_, { slots, expose }) {
      expose({ start() {}, stop() {} })
      return () => slots.default?.()
    },
  }),
}))
import TwilioCallUI from '@/components/Telephony/TwilioCallUI.vue'

describe('Twilio incoming-call registration', () => {
  let app, root, ui
  beforeEach(async () => {
    vi.useFakeTimers()
    root = document.createElement('div')
    document.body.append(root)
    app = createApp(TwilioCallUI)
    app.config.globalProperties.__ = globalThis.__
    app.component(
      // eslint-disable-next-line vue/no-reserved-component-names
      'Button',
      defineComponent({
        props: {
          label: String,
          icon: [String, Object, Function],
          tooltip: String,
        },
        setup(props, { attrs }) {
          return () => h('button', attrs, props.label || props.tooltip)
        },
      }),
    )
    ui = app.mount(root)
    await ui.setup()
    await nextTick()
  })
  afterEach(() => {
    app.unmount()
    root.remove()
    vi.useRealTimers()
  })

  it('registers again after the registration drops', async () => {
    const device = mocks.device
    expect(device.register).toHaveBeenCalledTimes(1)
    device.state = 'unregistered'
    device.emit('unregistered')
    await vi.advanceTimersByTimeAsync(2500)
    expect(device.register).toHaveBeenCalledTimes(2)
    expect(device.updateToken).toHaveBeenCalledWith('test-only')
  })

  it('keeps checking once registered, and leaves a live registration alone', async () => {
    const device = mocks.device
    device.emit('registered')
    await vi.advanceTimersByTimeAsync(31000)
    expect(device.register).toHaveBeenCalledTimes(1)

    device.state = 'unregistered'
    await vi.advanceTimersByTimeAsync(31000)
    expect(device.register).toHaveBeenCalledTimes(2)
  })

  it('shows the incoming call popup', async () => {
    const call = { parameters: { From: '+442079460123' }, on: vi.fn() }
    mocks.device.emit('incoming', call)
    await nextTick()
    expect(root.textContent).toContain('Incoming call')
    expect(root.textContent).toContain('Accept')
  })
})
