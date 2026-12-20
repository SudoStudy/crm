<template>
  <Button
    v-if="aiCallingEnabled"
    :tooltip="__('AI call: Amy calls this school')"
    :aria-label="__('AI call')"
    icon="lucide-bot"
    @click="openAICall(doctype, docname)"
  />
</template>
<script setup>
import { aiCallingEnabled, openAICall } from '@/composables/aiCall'

defineProps({
  doctype: { type: String, required: true },
  docname: { type: String, required: true },
})
</script>
