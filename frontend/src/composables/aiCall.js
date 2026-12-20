import { call, createResource, toast } from 'frappe-ui'
import { ref } from 'vue'

const API = 'crm.integrations.ai_calling.api.'

export const aiCallingEnabled = ref(false)
// The { doctype, docname } whose "AI call" dialog is open.
export const aiCallTarget = ref(null)
// The call shown in the floating panel; it stays after the call ends until closed.
export const activeAICall = ref(null)

const status = createResource({
  url: API + 'is_enabled',
  cache: 'Is AI Calling Enabled',
  onSuccess: (enabled) => (aiCallingEnabled.value = Boolean(enabled)),
})

export const refreshAICalling = () => status.fetch()

export function openAICall(doctype, docname) {
  aiCallTarget.value = { doctype, docname }
}

/** Show an update, unless it is for a different call than the one on screen. */
export function applyAICall(update) {
  const current = activeAICall.value
  if (!update) return
  if (current?.live && current.name !== update.name) return
  // A slow poll can arrive after the final update.
  if (current?.name === update.name && !current.live && update.live) return
  if (!current && !update.live) return
  if (current && !current.live && current.name !== update.name && !update.live)
    return
  activeAICall.value = update
}

export async function startAICall(details) {
  const started = await call(API + 'start_call', details)
  activeAICall.value = started
  return started
}

export async function refreshAICall() {
  const name = activeAICall.value?.name
  if (name) applyAICall(await call(API + 'get_call', { name }))
}

export async function resumeAICall() {
  applyAICall(await call(API + 'get_my_live_call'))
}

export async function endAICall() {
  try {
    applyAICall(await call(API + 'end_call', { name: activeAICall.value.name }))
  } catch (error) {
    toast.error(error.messages?.[0] || __('Could not end the call'))
  }
}

export const getAICallOptions = (target) =>
  call(API + 'get_call_options', target)
