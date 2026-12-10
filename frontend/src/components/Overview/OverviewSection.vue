<template>
  <section
    :aria-labelledby="`${id}-title`"
    class="rounded-lg border border-outline-gray-1"
  >
    <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
      <button
        type="button"
        class="flex min-w-0 items-center gap-2 text-left"
        :aria-expanded="open"
        :aria-controls="`${id}-body`"
        @click="open = !open"
      >
        <LucideChevronRight
          class="size-4 shrink-0 text-ink-gray-5 transition-transform"
          :class="open ? 'rotate-90' : ''"
          aria-hidden="true"
        />
        <span :id="`${id}-title`" class="text-sm font-semibold text-ink-gray-9">
          {{ title }}
        </span>
        <span v-if="description" class="truncate text-xs text-ink-gray-5">{{
          description
        }}</span>
      </button>
      <div v-if="open && $slots.actions" class="flex flex-wrap gap-2">
        <slot name="actions" />
      </div>
    </div>
    <div
      v-if="open"
      :id="`${id}-body`"
      class="border-t border-outline-gray-1 px-4 py-4"
    >
      <slot />
    </div>
  </section>
</template>
<script setup>
import LucideChevronRight from '~icons/lucide/chevron-right'

defineProps({
  id: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, default: '' },
})
const open = defineModel('open', { type: Boolean, default: true })
</script>
