<template>
  <Dropdown :options="options">
    <Button :tooltip="__('Make a Call')" :icon="PhoneIcon" />
  </Dropdown>
  <Dialog
    v-model:open="showOtherNumber"
    :title="__('Call another number')"
    :actions="[
      {
        label: __('Call'),
        variant: 'solid',
        disabled: !otherNumber.trim(),
        onClick: callOtherNumber,
      },
    ]"
  >
    <template #default>
      <div class="flex flex-col gap-2">
        <FormControl
          v-model="otherNumber"
          type="tel"
          :label="__('Phone number')"
          placeholder="+44 20 7946 0000"
          autofocus
          @keydown.enter="callOtherNumber"
        />
        <p class="text-p-sm text-ink-gray-5">
          {{
            __(
              "The call is saved on this record. The number isn't added to it.",
            )
          }}
        </p>
      </div>
    </template>
  </Dialog>
</template>
<script setup>
import PhoneIcon from '@/components/Icons/PhoneIcon.vue'
import { globalStore } from '@/stores/global'
import { Dialog, Dropdown, FormControl } from 'frappe-ui'
import { computed, ref } from 'vue'

const props = defineProps({
  // [{ label, number }]; empty or duplicate numbers are skipped
  numbers: { type: Array, default: () => [] },
  doctype: { type: String, required: true },
  docname: { type: String, required: true },
})

const { makeCall } = globalStore()

const showOtherNumber = ref(false)
const otherNumber = ref('')

const reference = computed(() => ({
  doctype: props.doctype,
  name: props.docname,
}))

const options = computed(() => {
  const seen = new Set()
  const saved = []
  for (const { label, number } of props.numbers) {
    const value = (number || '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    saved.push({
      label: `${label}: ${value}`,
      icon: 'phone',
      onClick: () => makeCall(value, reference.value),
    })
  }
  return [
    ...saved,
    {
      label: __('Call another number…'),
      icon: 'hash',
      onClick: () => {
        otherNumber.value = ''
        showOtherNumber.value = true
      },
    },
  ]
})

function callOtherNumber() {
  const number = otherNumber.value.trim()
  if (!number) return
  showOtherNumber.value = false
  makeCall(number, reference.value)
}
</script>
