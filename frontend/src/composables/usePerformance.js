import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { call } from 'frappe-ui'
import { normalizeFilters } from '@/utils/performance'

/**
 * Pipeline/target summary and the activity feed. Loads are lazy: ``summaryActive``
 * and ``activityActive`` gate fetching (e.g. by Overview tab), and
 * ``activitySalesperson`` lets the feed follow a different selection than the
 * pipeline filters. Defaults keep the original eager behaviour.
 */
export function usePerformance({
  summaryActive = () => true,
  activityActive = () => true,
  activitySalesperson = () => null,
} = {}) {
  const route = useRoute()
  const router = useRouter()
  const context = ref(null)
  const contextError = ref('')
  const contextLoading = ref(false)
  const filters = computed(() =>
    context.value ? normalizeFilters(route.query, context.value) : null,
  )
  const summary = ref(null)
  const activity = ref(null)
  const summaryError = ref('')
  const activityError = ref('')
  const summaryLoading = ref(false)
  const activityLoading = ref(false)
  const dealPage = ref(1)
  const activityPage = ref(1)
  let summaryRequest = 0
  let activityRequest = 0
  let contextRequest = 0

  async function loadContext() {
    const request = ++contextRequest
    contextLoading.value = true
    contextError.value = ''
    try {
      const data = await call('crm.api.performance.get_context')
      if (request === contextRequest) context.value = data
    } catch (error) {
      if (request === contextRequest)
        contextError.value =
          error.message || 'Unable to load Performance access.'
    } finally {
      if (request === contextRequest) contextLoading.value = false
    }
  }

  async function loadSummary(page = dealPage.value) {
    if (!filters.value) return
    const request = ++summaryRequest
    summaryLoading.value = true
    summaryError.value = ''
    summary.value = null
    dealPage.value = page
    const { salesperson, period, anchor } = filters.value
    try {
      const data = await call('crm.api.performance.get_summary', {
        salesperson,
        period,
        anchor,
        page,
        page_size: 20,
      })
      if (request === summaryRequest) summary.value = data
    } catch (error) {
      if (request === summaryRequest)
        summaryError.value = error.message || 'Unable to load target progress.'
    } finally {
      if (request === summaryRequest) summaryLoading.value = false
    }
  }

  async function loadActivity(page = activityPage.value) {
    if (!filters.value) return
    const request = ++activityRequest
    activityLoading.value = true
    activityError.value = ''
    activity.value = null
    activityPage.value = page
    const { mode, kind } = filters.value
    const salesperson = activitySalesperson() || filters.value.salesperson
    try {
      const data = await call('crm.api.performance.get_activity', {
        salesperson,
        mode,
        kind,
        page,
        page_size: 50,
      })
      if (request === activityRequest) activity.value = data
    } catch (error) {
      if (request === activityRequest)
        activityError.value = error.message || 'Unable to load daily activity.'
    } finally {
      if (request === activityRequest) activityLoading.value = false
    }
  }

  function updateFilters(changes) {
    return router.replace({
      query: {
        ...route.query,
        ...normalizeFilters({ ...filters.value, ...changes }, context.value),
      },
    })
  }

  // Reload only when a gated section is visible and its inputs changed since
  // its last load, so switching tabs back does not refetch.
  let summaryKey = null
  let activityKey = null
  watch(
    () =>
      filters.value &&
      summaryActive() &&
      [
        filters.value.salesperson,
        filters.value.period,
        filters.value.anchor,
      ].join('|'),
    (key) => {
      if (!key || key === summaryKey) return
      summaryKey = key
      loadSummary(1)
    },
  )
  watch(
    () =>
      filters.value &&
      activityActive() &&
      [
        activitySalesperson() || filters.value.salesperson,
        filters.value.mode,
        filters.value.kind,
      ].join('|'),
    (key) => {
      if (!key || key === activityKey) return
      activityKey = key
      loadActivity(1)
    },
  )
  onBeforeUnmount(() => {
    summaryRequest++
    activityRequest++
    contextRequest++
  })
  loadContext()

  return {
    context,
    contextError,
    contextLoading,
    filters,
    summary,
    activity,
    summaryError,
    activityError,
    summaryLoading,
    activityLoading,
    loadContext,
    loadSummary,
    loadActivity,
    updateFilters,
    dealPage,
    activityPage,
  }
}
