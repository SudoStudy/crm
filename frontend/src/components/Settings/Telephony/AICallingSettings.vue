<template>
  <SettingsLayoutBase>
    <template #title>
      <div class="flex items-center gap-1">
        <Button
          variant="ghost"
          icon-left="lucide-chevron-left"
          :label="__('AI Calling')"
          size="md"
          class="-ml-4 !max-w-96 !justify-start !pr-0 text-2xl-semibold hover:bg-transparent hover:opacity-70"
          @click="emit('updateStep', 'telephony-settings')"
        />
        <Badge
          v-if="isDirty"
          :label="__('Not Saved')"
          variant="subtle"
          theme="orange"
        />
      </div>
    </template>
    <template #header-actions>
      <div v-if="settings.doc" class="flex gap-2">
        <Button
          v-if="settings.originalDoc?.enabled && !isDirty"
          :label="__('Test connection')"
          :loading="testing"
          @click="test"
        />
        <Button
          variant="solid"
          :label="__('Update')"
          :loading="settings.save.loading"
          :disabled="!isDirty"
          @click="update"
        />
      </div>
    </template>
    <template #content>
      <div v-if="settings.doc" class="space-y-4">
        <div class="flex items-center justify-between gap-8">
          <div class="flex flex-col">
            <div class="text-p-base-medium text-ink-gray-7">
              {{ __('Enable AI calling') }}
            </div>
            <div class="text-p-sm text-ink-gray-5">
              {{ __('Adds an AI call button to every lead and deal') }}
            </div>
          </div>
          <Switch v-model="settings.doc.enabled" size="sm" />
        </div>
        <FormControl
          v-model="settings.doc.service_url"
          type="text"
          :label="__('Calling service URL')"
          placeholder="https://voice-agent.example.com"
          autocomplete="off"
        />
        <Password
          v-model="settings.doc.service_secret"
          :label="__('Service secret')"
          placeholder="************"
        />
        <FormControl
          v-model="settings.doc.daily_limit"
          type="number"
          min="0"
          :label="__('Calls per day, whole team (0 for no limit)')"
        />
        <ErrorMessage :message="settings.save.error" />
      </div>
      <div
        v-else-if="settings.get.loading"
        class="mt-[35%] flex items-center justify-center"
      >
        <LoadingIndicator class="size-6" />
      </div>
    </template>
  </SettingsLayoutBase>
</template>
<script setup>
import { refreshAICalling } from '@/composables/aiCall'
import { useDocument } from '@/data/document'
import {
  Badge,
  ErrorMessage,
  FormControl,
  LoadingIndicator,
  Switch,
  call,
  toast,
} from 'frappe-ui'
import { computed, ref } from 'vue'

const emit = defineEmits(['updateStep'])

const { document: settings } = useDocument(
  'CRM AI Calling Settings',
  'CRM AI Calling Settings',
)

const isDirty = computed(
  () =>
    settings.doc &&
    settings.originalDoc &&
    JSON.stringify(settings.doc) !== JSON.stringify(settings.originalDoc),
)

function update() {
  settings.save.submit(null, {
    onSuccess: () => {
      settings.reload()
      refreshAICalling()
    },
  })
}

const testing = ref(false)
async function test() {
  testing.value = true
  try {
    await call('crm.integrations.ai_calling.api.test_connection')
    toast.success(__('Connected to the calling service'))
  } catch (error) {
    toast.error(error.messages?.[0] || __('Could not connect'))
  } finally {
    testing.value = false
  }
}
</script>
