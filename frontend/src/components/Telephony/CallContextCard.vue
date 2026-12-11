<template>
  <div
    class="w-full cursor-default rounded-md bg-surface-gray-9 p-3 text-sm"
    data-testid="call-context"
    @pointerdown.stop
  >
    <div v-if="loading && !record" class="text-ink-gray-4">
      {{ __('Looking up this number…') }}
    </div>
    <template v-else-if="record">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="truncate text-base font-medium text-ink-gray-1">
            {{ record.organization || record.person || record.name }}
          </div>
          <div
            v-if="record.organization && record.person"
            class="truncate text-ink-gray-4"
          >
            {{ record.person }}
          </div>
        </div>
        <span
          v-if="record.status"
          class="shrink-0 rounded bg-surface-gray-7 px-1.5 py-0.5 text-xs text-ink-gray-2"
        >
          {{ record.status }}
        </span>
      </div>
      <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <template v-for="row in rows" :key="row.label">
          <dt class="text-ink-gray-4">{{ row.label }}</dt>
          <dd class="break-words text-ink-gray-2">{{ row.value }}</dd>
        </template>
      </dl>
      <Button
        class="mt-3 w-full"
        :label="
          record.doctype === 'CRM Deal' ? __('Open deal') : __('Open lead')
        "
        @click="emit('open', record)"
      />
    </template>
    <template v-else-if="context.number">
      <div class="text-ink-gray-3">
        {{ __('This number is not in the CRM.') }}
      </div>
      <Button
        class="mt-3 w-full"
        :label="__('Create lead')"
        @click="emit('create-lead', context.number)"
      />
    </template>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { callContextRows } from '@/utils/callContext'

const props = defineProps({
  context: { type: Object, required: true },
  loading: { type: Boolean, default: false },
})
const emit = defineEmits(['open', 'create-lead'])

const record = computed(() => props.context?.record || null)
const rows = computed(() => callContextRows(props.context, __))
</script>
