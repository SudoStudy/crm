import { onBeforeUnmount, ref, watch } from 'vue'
import { call } from 'frappe-ui'

/**
 * Loads aggregate activity metrics for the Overview Activity tab.
 * ``params`` is a getter returning {from, to, granularity, rep, hours} or null while
 * the tab is hidden or access is still loading. Late responses are discarded.
 */
export function useActivityOverview(params) {
  const metrics = ref(null)
  const loading = ref(false)
  const error = ref('')
  let request = 0
  let lastKey = null

  async function load() {
    const value = params()
    if (!value) return
    const current = ++request
    loading.value = true
    error.value = ''
    try {
      const data = await call('crm.api.performance.get_activity_metrics', {
        from_date: value.from,
        to_date: value.to,
        granularity: value.granularity,
        salesperson: value.rep,
        ...(value.hours ? { hours: value.hours } : {}),
      })
      if (current === request) metrics.value = data
    } catch (err) {
      if (current === request) {
        metrics.value = null
        error.value = err?.message || 'Unable to load activity.'
      }
    } finally {
      if (current === request) loading.value = false
    }
  }

  watch(
    () => {
      const value = params()
      return value
        ? [
            value.from,
            value.to,
            value.granularity,
            value.rep,
            value.hours,
          ].join('|')
        : null
    },
    (key) => {
      if (!key || key === lastKey) return
      lastKey = key
      load()
    },
    { immediate: true },
  )
  onBeforeUnmount(() => request++)

  return { metrics, loading, error, load }
}
