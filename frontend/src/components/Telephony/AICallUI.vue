<template>
  <Dialog
    v-model:open="showDialog"
    :title="options ? __('AI call to {0}', [options.school]) : __('AI call')"
  >
    <template #default>
      <div v-if="loadError" class="text-base text-ink-red-4">
        {{ loadError }}
      </div>
      <div v-else-if="!options" class="flex justify-center py-8">
        <LoadingIndicator class="size-5" />
      </div>
      <form v-else class="flex flex-col gap-4" @submit.prevent="start">
        <p class="text-p-base text-ink-gray-6">
          {{
            __(
              'Amy asks for the right person, pitches SudoStudy and saves the recording, transcript and follow-up tasks here.',
            )
          }}
        </p>
        <p v-if="!options.numbers.length" class="text-base text-ink-red-4">
          {{ __('Add a phone number to this record first.') }}
        </p>
        <FormControl
          v-else
          v-model="number"
          type="select"
          :label="__('Number')"
          :options="numberOptions"
        />
        <p v-if="numberNote" class="-mt-2 text-sm" :class="numberNote.class">
          {{ numberNote.text }}
        </p>
        <FormControl
          v-model="contact"
          type="text"
          maxlength="140"
          :label="__('Ask for')"
          :placeholder="__('Leave empty to ask for the right person')"
        />
        <FormControl
          v-model="instructions"
          type="textarea"
          :rows="3"
          maxlength="1000"
          :label="__('Goal for this call (optional)')"
          :placeholder="
            __('e.g. They asked for a demo after the holidays. Agree a day.')
          "
        />
        <ErrorMessage :message="startError" />
        <div class="flex justify-end">
          <Button
            type="submit"
            variant="solid"
            :label="__('Start AI call')"
            icon-left="lucide-phone"
            :loading="starting"
            :disabled="!selectedNumber?.valid"
          />
        </div>
      </form>
    </template>
  </Dialog>

  <section
    v-if="activeAICall"
    class="fixed bottom-4 right-4 z-20 flex max-h-[min(34rem,calc(100vh-2rem))] w-[calc(100vw-2rem)] flex-col rounded-lg border bg-surface-elevation-1 shadow-2xl sm:w-96"
    :aria-label="__('AI call')"
    data-testid="ai-call-panel"
  >
    <header class="flex items-start gap-2 border-b p-3">
      <div class="min-w-0 flex-1">
        <router-link
          :to="recordRoute"
          class="block truncate text-base-medium text-ink-gray-9 hover:underline"
        >
          {{ activeAICall.school }}
        </router-link>
        <div class="text-sm text-ink-gray-5" aria-live="polite">
          {{ statusText }}
          <span v-if="timer" data-testid="ai-call-timer">· {{ timer }}</span>
        </div>
      </div>
      <Button
        variant="ghost"
        :icon="minimized ? 'lucide-chevron-up' : 'lucide-chevron-down'"
        :tooltip="minimized ? __('Show') : __('Minimize')"
        @click="minimized = !minimized"
      />
      <Button
        v-if="!activeAICall.live"
        variant="ghost"
        icon="lucide-x"
        :tooltip="__('Close')"
        @click="activeAICall = null"
      />
    </header>
    <div
      v-show="!minimized"
      ref="scroller"
      class="flex min-h-24 flex-1 flex-col gap-2 overflow-y-auto p-3"
    >
      <p
        v-if="activeAICall.error"
        class="rounded bg-surface-red-1 p-2 text-p-sm text-ink-red-4"
      >
        {{ activeAICall.error }}
      </p>
      <div
        v-if="activeAICall.summary"
        class="rounded bg-surface-gray-2 p-2 text-p-sm text-ink-gray-8"
      >
        <div class="mb-1 text-sm text-ink-gray-5">{{ __('Summary') }}</div>
        {{ activeAICall.summary }}
      </div>
      <p
        v-if="!turns.length"
        class="m-auto text-center text-p-sm text-ink-gray-5"
      >
        {{
          activeAICall.live
            ? __('The conversation appears here once someone answers.')
            : __('No conversation.')
        }}
      </p>
      <div
        v-for="(turn, i) in turns"
        :key="i"
        class="max-w-[85%] rounded-lg px-3 py-2 text-p-sm text-ink-gray-8"
        :class="
          turn.speaker === 'assistant'
            ? 'self-end bg-surface-blue-1'
            : 'self-start bg-surface-gray-2'
        "
      >
        <div class="text-xs text-ink-gray-5">
          {{ turn.speaker === 'assistant' ? __('Amy') : __('School') }}
        </div>
        {{ turn.text }}
      </div>
    </div>
    <footer v-if="activeAICall.live" class="border-t p-3">
      <Button
        class="w-full"
        theme="red"
        variant="subtle"
        icon-left="lucide-phone-off"
        :label="ending ? __('Ending…') : __('End call')"
        :disabled="ending || activeAICall.status === 'Wrapping Up'"
        @click="end"
      />
    </footer>
  </section>
</template>
<script setup>
import {
  activeAICall,
  aiCallTarget,
  applyAICall,
  endAICall,
  getAICallOptions,
  refreshAICall,
  refreshAICalling,
  resumeAICall,
  startAICall,
} from '@/composables/aiCall'
import { globalStore } from '@/stores/global'
import { clock, transcriptTurns } from '@/utils/aiCall'
import { Dialog, ErrorMessage, FormControl, LoadingIndicator } from 'frappe-ui'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const { $socket } = globalStore()

const options = ref(null)
const number = ref('')
const contact = ref('')
const instructions = ref('')
const loadError = ref('')
const startError = ref('')
const starting = ref(false)
const ending = ref(false)
const minimized = ref(false)
const scroller = ref(null)

const showDialog = computed({
  get: () => Boolean(aiCallTarget.value),
  set: (open) => {
    if (!open) aiCallTarget.value = null
  },
})

const selectedNumber = computed(() =>
  options.value?.numbers.find((n) => n.number === number.value),
)
const numberOptions = computed(() =>
  (options.value?.numbers || []).map((n) => ({
    label: `${n.label}: ${n.display}`,
    value: n.number,
  })),
)
const numberNote = computed(() => {
  const selected = selectedNumber.value
  if (!selected) return null
  if (!selected.valid)
    return {
      class: 'text-ink-red-4',
      text: __('Add the country code to this number, for example +44.'),
    }
  return selected.local_time
    ? {
        class: 'text-ink-gray-5',
        text: __('Local time there: {0}', [selected.local_time]),
      }
    : null
})

watch(aiCallTarget, async (target) => {
  // Keep the content while the closing dialog fades out.
  if (!target) return
  options.value = null
  loadError.value = startError.value = instructions.value = ''
  try {
    const data = await getAICallOptions(target)
    if (aiCallTarget.value !== target) return
    if (data.running) {
      activeAICall.value = data.running
      aiCallTarget.value = null
      return
    }
    options.value = data
    contact.value = data.contact
    number.value = (
      data.numbers.find((n) => n.valid) || data.numbers[0]
    )?.number
  } catch (error) {
    loadError.value = error.messages?.[0] || __('Could not load this record')
  }
})

async function start() {
  if (starting.value) return
  starting.value = true
  startError.value = ''
  try {
    await startAICall({
      ...aiCallTarget.value,
      number: number.value,
      contact: contact.value,
      instructions: instructions.value,
    })
    minimized.value = false
    aiCallTarget.value = null
  } catch (error) {
    startError.value = error.messages?.[0] || __('Could not start the call')
  } finally {
    starting.value = false
  }
}

async function end() {
  ending.value = true
  await endAICall()
  // Stays "Ending…" until the service confirms; a failed request can be retried.
  setTimeout(() => (ending.value = false), 8000)
}

const turns = computed(() => transcriptTurns(activeAICall.value?.transcript))
const recordRoute = computed(() =>
  activeAICall.value.doctype === 'CRM Deal'
    ? { name: 'Deal', params: { dealId: activeAICall.value.docname } }
    : { name: 'Lead', params: { leadId: activeAICall.value.docname } },
)
const statusText = computed(
  () =>
    ({
      Queued: __('Dialling…'),
      Ringing: __('Ringing…'),
      'In Progress': __('On the call'),
      'Wrapping Up': __('Saving the results…'),
    })[activeAICall.value.status] || __(activeAICall.value.status),
)

const now = ref(Date.now())
const receivedAt = ref(Date.now())
const timer = computed(() => {
  const active = activeAICall.value
  if (!active.live) return active.duration ? clock(active.duration) : ''
  if (active.status !== 'In Progress') return ''
  return clock(active.elapsed + (now.value - receivedAt.value) / 1000)
})

watch(activeAICall, (active, previous) => {
  receivedAt.value = now.value = Date.now()
  if (active?.name !== previous?.name) ending.value = false
})
// Follow the conversation while it runs; show the summary once it is done.
watch(
  () => [
    activeAICall.value?.live,
    turns.value.map((t) => t.text.length).join(),
  ],
  ([live]) =>
    nextTick(() =>
      scroller.value?.scrollTo?.({
        top: live ? scroller.value.scrollHeight : 0,
      }),
    ),
)

let tick, poll
onMounted(() => {
  refreshAICalling()
  resumeAICall().catch(() => {})
  $socket.on('crm_ai_call', applyAICall)
  tick = setInterval(() => (now.value = Date.now()), 1000)
  // Realtime can drop; polling keeps a live panel from getting stuck.
  poll = setInterval(() => {
    if (activeAICall.value?.live) refreshAICall().catch(() => {})
  }, 5000)
})
onBeforeUnmount(() => {
  $socket.off('crm_ai_call', applyAICall)
  clearInterval(tick)
  clearInterval(poll)
})
</script>
