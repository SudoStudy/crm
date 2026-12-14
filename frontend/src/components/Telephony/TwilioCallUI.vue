<template>
  <div v-show="showCallPopup" v-bind="$attrs">
    <div
      ref="callPopup"
      class="fixed z-20 flex max-h-[calc(100vh-2rem)] w-[22rem] cursor-move select-none flex-col overflow-y-auto rounded-lg bg-surface-gray-10 p-4 text-ink-gray-2 shadow-2xl"
      :style="popupStyle"
    >
      <div class="flex flex-row-reverse items-center gap-1">
        <MinimizeIcon
          class="h-4 w-4 cursor-pointer"
          @click="toggleCallWindow"
        />
      </div>
      <div class="flex flex-col items-center justify-center gap-3">
        <Avatar
          v-if="contact?.image"
          :image="contact.image"
          :label="contact.full_name"
          class="relative flex !h-24 !w-24 items-center justify-center [&>div]:text-[30px]"
          :class="onCall || calling ? '' : 'pulse'"
        />
        <div
          class="flex flex-col items-center justify-center gap-1 text-center"
        >
          <div class="text-2xl-medium" data-testid="call-name">
            {{ contact?.full_name || __('Unknown caller') }}
          </div>
          <div class="text-base text-ink-gray-4" data-testid="call-number">
            {{ calling || callStatus == 'initiating' ? __('Calling') : '' }}
            {{ callContext.display_number || phoneNumber }}
          </div>
        </div>
        <CallContextCard
          :context="callContext"
          :loading="getCallContext.loading"
          @open="openRecord"
          @create-lead="createLead"
        />
        <CountUpTimer ref="counterUp">
          <div v-if="onCall" class="my-1 text-base">
            {{ counterUp?.updatedTime }}
          </div>
        </CountUpTimer>
        <div v-if="!onCall" class="my-1 text-base">
          {{
            callStatus == 'initiating'
              ? __('Initiating call...')
              : callStatus == 'ringing'
                ? __('Ringing...')
                : calling
                  ? __('Calling...')
                  : __('Incoming call...')
          }}
        </div>
        <div v-if="onCall" class="flex gap-2">
          <Button
            :icon="muted ? 'mic-off' : 'mic'"
            class="rounded-full"
            @click="toggleMute"
          />
          <Button
            class="rounded-full"
            :tooltip="__('Keypad')"
            :aria-label="__('Keypad')"
            :aria-expanded="showKeypad"
            :icon="DialpadIcon"
            @pointerdown.stop
            @click="showKeypad = !showKeypad"
          />
          <Button
            class="cursor-pointer rounded-full"
            :tooltip="__('Add a Note')"
            :icon="NoteIcon"
            @click="openNoteModal"
          />
          <Button
            class="rounded-full bg-surface-red-7 hover:bg-surface-red-8 rotate-[135deg] text-ink-base"
            :tooltip="__('Hang Up')"
            :icon="PhoneIcon"
            @click="hangUpCall"
          />
        </div>
        <div v-else-if="calling || callStatus == 'initiating'">
          <Button
            size="md"
            variant="solid"
            theme="red"
            :label="__('Cancel')"
            class="rounded-lg text-ink-base"
            :disabled="callStatus == 'initiating'"
            @click="cancelCall"
          >
            <template #prefix>
              <PhoneIcon class="rotate-[135deg]" />
            </template>
          </Button>
        </div>
        <div
          v-if="onCall && showKeypad"
          ref="keypad"
          class="w-full cursor-default"
          role="group"
          :aria-label="__('Call keypad')"
          tabindex="0"
          @pointerdown.stop
          @keydown="handleKeypadKey"
        >
          <div class="mb-2 truncate text-center text-base" aria-live="polite">
            {{ sentDigits || __('Enter menu option or extension') }}
          </div>
          <div class="grid grid-cols-3 gap-2">
            <Button
              v-for="digit in keypadDigits"
              :key="digit"
              size="lg"
              :label="digit"
              :aria-label="__('Send {0}', [digit])"
              @click="sendDigit(digit)"
            />
          </div>
          <div
            v-if="keypadError"
            role="alert"
            class="mt-2 text-sm text-ink-red-2"
          >
            {{ keypadError }}
          </div>
        </div>
        <div
          v-if="!onCall && !calling && callStatus != 'initiating'"
          class="flex gap-2"
        >
          <Button
            size="md"
            variant="solid"
            theme="green"
            :label="__('Accept')"
            class="rounded-lg text-ink-base"
            :iconLeft="PhoneIcon"
            @click="acceptIncomingCall"
          />
          <Button
            size="md"
            variant="solid"
            theme="red"
            :label="__('Reject')"
            class="rounded-lg text-ink-base"
            @click="rejectIncomingCall"
          >
            <template #prefix>
              <PhoneIcon class="rotate-[135deg]" />
            </template>
          </Button>
        </div>
      </div>
    </div>
  </div>
  <div
    v-show="showSmallCallWindow"
    class="ml-2 flex cursor-pointer select-none items-center justify-between gap-3 rounded-lg bg-surface-gray-10 px-2 py-[7px] text-base text-ink-gray-2"
    v-bind="$attrs"
    @click="toggleCallWindow"
  >
    <div class="flex items-center gap-2">
      <Avatar
        v-if="contact?.image"
        :image="contact.image"
        :label="contact.full_name"
        class="relative flex !h-5 !w-5 items-center justify-center"
      />
      <div class="max-w-[160px] truncate">
        {{ contact?.full_name || callContext.display_number || phoneNumber }}
      </div>
    </div>
    <div v-if="onCall" class="flex items-center gap-2">
      <div class="my-1 min-w-[40px] text-center">
        {{ counterUp?.updatedTime }}
      </div>
      <Button
        variant="solid"
        theme="red"
        class="!h-6 !w-6 rounded-full rotate-[135deg] text-ink-base"
        :icon="PhoneIcon"
        @click.stop="hangUpCall"
      />
    </div>
    <div v-else-if="calling" class="flex items-center gap-3">
      <div class="my-1">
        {{ callStatus == 'ringing' ? __('Ringing...') : __('Calling...') }}
      </div>
      <Button
        variant="solid"
        theme="red"
        class="!h-6 !w-6 rounded-full rotate-[135deg] text-ink-base"
        :icon="PhoneIcon"
        @click.stop="cancelCall"
      />
    </div>
    <div v-else class="flex items-center gap-2">
      <Button
        variant="solid"
        theme="green"
        class="pulse relative !h-6 !w-6 rounded-full animate-pulse text-ink-base"
        :tooltip="__('Accept Call')"
        :icon="PhoneIcon"
        @click.stop="acceptIncomingCall"
      />
      <Button
        variant="solid"
        theme="red"
        class="!h-6 !w-6 rounded-full rotate-[135deg] text-ink-base"
        :tooltip="__('Reject Call')"
        :icon="PhoneIcon"
        @click.stop="rejectIncomingCall"
      />
    </div>
  </div>
  <LeadModal
    v-if="showLeadModal"
    v-model="showLeadModal"
    :defaults="{ mobile_no: phoneNumber }"
  />
</template>

<script setup>
import NoteIcon from '@/components/Icons/NoteIcon.vue'
import MinimizeIcon from '@/components/Icons/MinimizeIcon.vue'
import PhoneIcon from '@/components/Icons/PhoneIcon.vue'
import DialpadIcon from '@/components/Icons/DialpadIcon.vue'
import { createCallDigitQueue, keypadDigitFromEvent } from '@/utils/callKeypad'
import CountUpTimer from '@/components/CountUpTimer.vue'
import CallContextCard from '@/components/Telephony/CallContextCard.vue'
import { useDoctypeModal } from '@/composables/doctypeModal'
import { Device } from '@twilio/voice-sdk'
import { useDraggable, useWindowSize, useElementSize } from '@vueuse/core'
import { useTelemetry, useOnboarding } from 'frappe-ui/frappe'
import { Avatar, call, createResource } from 'frappe-ui'
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onUnmounted,
  ref,
  watch,
} from 'vue'
import { useRouter } from 'vue-router'

const { capture } = useTelemetry()
const { updateOnboardingStep } = useOnboarding('frappecrm')

let device = ''
let log = ref('Connecting...')
let _call = null

let showCallPopup = ref(false)
let showSmallCallWindow = ref(false)
let onCall = ref(false)
let calling = ref(false)
let muted = ref(false)
let callPopup = ref(null)
let counterUp = ref(null)
let callStatus = ref('')
const showKeypad = ref(false)
const keypad = ref(null)
const sentDigits = ref('')
const keypadError = ref('')
const keypadDigits = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '*',
  '0',
  '#',
]
watch(showKeypad, async (visible) => {
  if (visible) {
    await nextTick()
    keypad.value?.focus()
  }
})

watch(onCall, () => {
  digitQueue.clear()
  showKeypad.value = false
  sentDigits.value = ''
  keypadError.value = ''
})

const digitQueue = createCallDigitQueue({
  getCall: () => _call,
  isConnected: () => onCall.value,
  onSent: (digit) => {
    // Keep a short, in-memory display only; menu input is never logged or saved.
    sentDigits.value = (sentDigits.value + digit).slice(-24)
  },
  onError: () => {
    keypadError.value = __('Could not send digit. Please try again.')
  },
})
onUnmounted(() => digitQueue.clear())

function sendDigit(digit) {
  keypadError.value = ''
  digitQueue.send(digit)
}

function handleKeypadKey(event) {
  const digit = keypadDigitFromEvent(event)
  if (!digit) return
  event.preventDefault()
  event.stopPropagation()
  sendDigit(digit)
}

const phoneNumber = ref('')

const contact = ref({
  full_name: '',
  image: '',
  mobile_no: '',
})

const emptyContext = () => ({ number: '', display_number: '', record: null })
const callContext = ref(emptyContext())
const callReference = ref(null)

// Look the number up afresh on every call: the lead may have changed (or been
// created) since the last call with the same number.
function setCallNumber(value, reference = null) {
  callReference.value = reference
  phoneNumber.value = value || ''
  callContext.value = { ...emptyContext(), number: phoneNumber.value }
  contact.value = { full_name: '', image: '', mobile_no: phoneNumber.value }
  if (phoneNumber.value) getCallContext.fetch()
}

// Who is on the line and where things stand with them (lead/deal, owner, next step).
const getCallContext = createResource({
  url: 'crm.integrations.api.get_call_context',
  makeParams() {
    return {
      phone_number: phoneNumber.value,
      reference_doctype: callReference.value?.doctype,
      reference_docname: callReference.value?.name,
    }
  },
  onSuccess(data) {
    if (!data || data.number !== phoneNumber.value) return
    callContext.value = data
    contact.value = {
      full_name: data.name || '',
      image: data.image || '',
      mobile_no: data.number,
    }
  },
})

const router = useRouter()
function openRecord(record) {
  if (!record?.name) return
  const route =
    record.doctype === 'CRM Deal'
      ? { name: 'Deal', params: { dealId: record.name } }
      : { name: 'Lead', params: { leadId: record.name } }
  router.push(route)
}

const LeadModal = defineAsyncComponent(
  () => import('@/components/Modals/LeadModal.vue'),
)
const showLeadModal = ref(false)
function createLead() {
  showLeadModal.value = true
}
// After "Create lead", show the new lead on the card.
watch(showLeadModal, (open) => {
  if (!open && phoneNumber.value) getCallContext.fetch()
})

const { showModal } = useDoctypeModal()
const note = ref({
  name: '',
  title: '',
  content: '',
})

function openNoteModal() {
  showModal({
    name: note.value.name || null,
    doctype: 'CRM Call Log',
    title: 'Call Log',
    callbacks: {
      afterInsert: (n) => updateNote(n, true),
      afterUpdate: updateNote,
    },
  })
}

async function updateNote(_note, isInsert = false) {
  note.value = _note
  if (isInsert && _note.name) {
    await call('crm.integrations.api.add_note_to_call_log', {
      call_sid: _call.parameters.CallSid,
      note: _note,
    })
    updateOnboardingStep('create_first_note')
    capture('note_created')
  } else {
    capture('note_updated')
  }
}

const { width, height } = useWindowSize()

let { x, y } = useDraggable(callPopup, {
  initialValue: { x: width.value - 380, y: height.value - 520 },
  preventDefault: true,
  capture: false,
})
const { height: popupHeight } = useElementSize(callPopup, undefined, {
  box: 'border-box',
})
const { width: popupWidth } = useElementSize(callPopup, undefined, {
  box: 'border-box',
})
const popupStyle = computed(() => ({
  left: `${Math.max(16, Math.min(x.value, width.value - (popupWidth.value || 352) - 16))}px`,
  top: `${Math.max(16, Math.min(y.value, height.value - popupHeight.value - 16))}px`,
}))

async function startupClient() {
  log.value = 'Requesting Access Token...'

  try {
    const data = await call('crm.integrations.twilio.api.generate_access_token')
    log.value = 'Got a token.'
    intitializeDevice(data.token)
  } catch (err) {
    log.value = 'An error occurred. ' + err.message
  }
}

function intitializeDevice(token) {
  device = new Device(token, {
    codecPreferences: ['opus', 'pcmu'],
    fakeLocalDTMF: true,
    enableRingingState: true,
  })

  addDeviceListeners()

  device.register()
  keepRegistered()
}

// Incoming calls only reach browsers whose Twilio device is registered. Registration can drop
// (sleeping laptop, lost network, background tab), so keep re-registering while the CRM is open.
const REGISTRATION_CHECK_MS = 30 * 1000
let registrationTimer = null
let reregistering = false

async function ensureRegistered() {
  if (!device || reregistering || device.state === 'destroyed') return
  if (device.state === 'registered' || device.state === 'registering') return
  if (device.isBusy) return
  reregistering = true
  try {
    const data = await call('crm.integrations.twilio.api.generate_access_token')
    // No token means this user can't take calls (e.g. no Twilio number): don't keep retrying.
    if (!data?.token) return
    device.updateToken(data.token)
    await device.register()
  } catch (err) {
    log.value = 'Could not re-register for incoming calls: ' + err.message
  } finally {
    reregistering = false
  }
}

function onVisibleOrOnline() {
  if (document.visibilityState === 'visible') ensureRegistered()
}

function startRegistrationCheck() {
  if (!registrationTimer) {
    registrationTimer = setInterval(ensureRegistered, REGISTRATION_CHECK_MS)
  }
}

function keepRegistered() {
  document.addEventListener('visibilitychange', onVisibleOrOnline)
  window.addEventListener('online', ensureRegistered)
  window.addEventListener('focus', ensureRegistered)
  document.addEventListener('click', askNotificationPermission, { once: true })
}

onUnmounted(() => {
  clearInterval(registrationTimer)
  document.removeEventListener('visibilitychange', onVisibleOrOnline)
  window.removeEventListener('online', ensureRegistered)
  window.removeEventListener('focus', ensureRegistered)
  document.removeEventListener('click', askNotificationPermission)
})

// A browser notification so an incoming call is noticed when the CRM tab isn't in front.
function askNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {})
  }
}

let incomingNotification = null
function notifyIncomingCall(from) {
  if (!('Notification' in window) || Notification.permission !== 'granted')
    return
  if (document.visibilityState === 'visible' && document.hasFocus()) return
  try {
    incomingNotification = new Notification(__('Incoming call'), {
      body: __('{0} is calling. Click to answer in the CRM.', [
        from || __('Unknown number'),
      ]),
      tag: 'crm-incoming-call',
      requireInteraction: true,
    })
    incomingNotification.onclick = () => {
      window.focus()
      incomingNotification?.close()
    }
  } catch {
    incomingNotification = null
  }
}

function closeIncomingNotification() {
  incomingNotification?.close()
  incomingNotification = null
}

function addDeviceListeners() {
  device.on('registered', () => {
    log.value = 'Ready to make and receive calls!'
    // From the first successful registration on, check regularly that it hasn't dropped.
    startRegistrationCheck()
  })

  device.on('unregistered', () => {
    log.value = 'Logged out'
    setTimeout(ensureRegistered, 2000)
  })

  device.on('error', (error) => {
    log.value = 'Twilio.Device Error: ' + error.message
    setTimeout(ensureRegistered, 30000)
  })

  device.on('incoming', handleIncomingCall)

  device.on('tokenWillExpire', async () => {
    const data = await call('crm.integrations.twilio.api.generate_access_token')
    device.updateToken(data.token)
  })
}

function toggleMute() {
  if (_call.isMuted()) {
    _call.mute(false)
    muted.value = false
  } else {
    _call.mute()
    muted.value = true
  }
}

function handleIncomingCall(call) {
  log.value = `Incoming call from ${call.parameters.From}`
  setCallNumber(call.parameters.From)

  showCallPopup.value = true
  _call = call
  notifyIncomingCall(call.parameters.From)

  _call.on('accept', (conn) => {
    console.log('conn', conn)
  })

  // add event listener to call object
  call.on('accept', closeIncomingNotification)
  call.on('cancel', closeIncomingNotification)
  call.on('reject', closeIncomingNotification)
  call.on('cancel', handleDisconnectedIncomingCall)
  call.on('disconnect', handleDisconnectedIncomingCall)
  call.on('reject', handleDisconnectedIncomingCall)
}

async function acceptIncomingCall() {
  log.value = 'Accepted incoming call.'
  onCall.value = true
  await _call.accept()
  counterUp.value.start()
}

function rejectIncomingCall() {
  _call.reject()
  log.value = 'Rejected incoming call'
  showCallPopup.value = false
  showSmallCallWindow.value = false

  callStatus.value = ''
  muted.value = false
}

function hangUpCall() {
  _call.disconnect()
  log.value = 'Hanging up incoming call'
  onCall.value = false
  callStatus.value = ''
  muted.value = false
  note.value = {
    name: '',
    title: '',
    content: '',
  }
  counterUp.value.stop()
}

function handleDisconnectedIncomingCall() {
  log.value = `Call ended from handle disconnected Incoming call.`
  showCallPopup.value = false
  showSmallCallWindow.value = false
  _call = null
  muted.value = false
  onCall.value = false
  counterUp.value.stop()
}

async function makeOutgoingCall(number, reference = null) {
  setCallNumber(number, reference)

  if (device) {
    log.value = `Attempting to call ${number} ...`

    try {
      _call = await device.connect({
        params: {
          To: number,
          ...(reference?.doctype && reference?.name
            ? {
                ReferenceDoctype: reference.doctype,
                ReferenceDocname: reference.name,
              }
            : {}),
        },
      })

      showCallPopup.value = true
      callStatus.value = 'initiating'

      capture('make_outgoing_call')

      _call.on('messageReceived', (message) => {
        let info = message.content
        callStatus.value = info.CallStatus

        log.value = `Call status: ${info.CallStatus}`

        if (info.CallStatus == 'in-progress') {
          log.value = `Call in progress.`
          calling.value = false
          onCall.value = true
          counterUp.value.start()
        }
      })

      _call.on('accept', () => {
        log.value = `Initiated call!`
        showCallPopup.value = true
        calling.value = true
        onCall.value = false
      })
      _call.on('disconnect', () => {
        log.value = `Call ended from makeOutgoing call disconnect.`
        calling.value = false
        onCall.value = false
        showCallPopup.value = false
        showSmallCallWindow.value = false
        _call = null
        callStatus.value = ''
        muted.value = false
        counterUp.value.stop()
        note.value = {
          name: '',
          title: '',
          content: '',
        }
      })
      _call.on('cancel', () => {
        log.value = `Call ended from makeOutgoing call cancel.`
        calling.value = false
        onCall.value = false
        showCallPopup.value = false
        showSmallCallWindow.value = false
        _call = null
        callStatus.value = ''
        muted.value = false
        note.value = {
          name: '',
          title: '',
          content: '',
        }
        counterUp.value.stop()
      })
    } catch (error) {
      log.value = `Could not connect call: ${error.message}`
    }
  } else {
    log.value = 'Unable to make call.'
  }
}

function cancelCall() {
  _call.disconnect()
  showCallPopup.value = false
  showSmallCallWindow.value = false
  calling.value = false
  onCall.value = false
  callStatus.value = ''
  muted.value = false
  note.value = {
    name: '',
    title: '',
    content: '',
  }
}

function toggleCallWindow() {
  showCallPopup.value = !showCallPopup.value
  showSmallCallWindow.value = !showSmallCallWindow.value
}

watch(
  () => log.value,
  (value) => {
    console.log(value)
  },
  { immediate: true },
)

defineExpose({ makeOutgoingCall, setup: startupClient })
</script>

<style scoped>
.pulse::before {
  content: '';
  position: absolute;
  border: 1px solid green;
  width: calc(100% + 20px);
  height: calc(100% + 20px);
  border-radius: 50%;
  animation: pulse 1s linear infinite;
}

.pulse::after {
  content: '';
  position: absolute;
  border: 1px solid green;
  width: calc(100% + 20px);
  height: calc(100% + 20px);
  border-radius: 50%;
  animation: pulse 1s linear infinite;
  animation-delay: 0.3s;
}

@keyframes pulse {
  0% {
    transform: scale(0.5);
    opacity: 0;
  }

  50% {
    transform: scale(1);
    opacity: 1;
  }

  100% {
    transform: scale(1.3);
    opacity: 0;
  }
}
</style>
