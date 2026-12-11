<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-end gap-3">
      <label v-if="context.manager" class="grid gap-1 text-xs text-ink-gray-5"
        ><span>{{ __('Who') }}</span
        ><select
          :value="state.rep"
          aria-label="Rep"
          @change="emit('update', { rep: $event.target.value })"
        >
          <option value="all">{{ __('Everyone') }}</option>
          <option
            v-for="user in context.users"
            :key="user.name"
            :value="user.name"
          >
            {{ user.full_name || user.name }}
          </option>
        </select></label
      >
      <div v-else class="grid gap-1 text-xs text-ink-gray-5">
        <span>{{ __('Who') }}</span
        ><span class="py-2 text-sm text-ink-gray-9">{{ __('You') }}</span>
      </div>
      <label class="grid gap-1 text-xs text-ink-gray-5"
        ><span>{{ __('Date range') }}</span
        ><select
          :value="state.range"
          aria-label="Date range"
          @change="changeRange($event.target.value)"
        >
          <option
            v-for="preset in RANGE_PRESETS"
            :key="preset.value"
            :value="preset.value"
          >
            {{ __(preset.label) }}
          </option>
        </select></label
      >
      <template v-if="state.range === 'custom'">
        <label class="grid gap-1 text-xs text-ink-gray-5"
          ><span>{{ __('From') }}</span
          ><input
            type="date"
            aria-label="From date"
            :value="state.from"
            :max="context.today"
            @change="changeDate('from', $event.target.value)"
        /></label>
        <label class="grid gap-1 text-xs text-ink-gray-5"
          ><span>{{ __('To') }}</span
          ><input
            type="date"
            aria-label="To date"
            :value="state.to"
            :max="context.today"
            @change="changeDate('to', $event.target.value)"
        /></label>
      </template>
      <div class="grid gap-1">
        <span class="text-xs text-ink-gray-5">{{ __('Group by') }}</span>
        <div
          role="group"
          :aria-label="__('Group by')"
          class="flex gap-1 rounded-md bg-surface-gray-1 p-1"
        >
          <button
            v-for="grain in GRANULARITIES"
            :key="grain"
            type="button"
            :aria-pressed="state.granularity === grain"
            class="rounded px-3 py-1 text-sm"
            :class="
              state.granularity === grain
                ? 'bg-surface-base text-ink-gray-9 shadow-sm'
                : 'text-ink-gray-5'
            "
            @click="emit('update', { grain })"
          >
            {{ grainLabels[grain] }}
          </button>
        </div>
      </div>
      <p class="pb-2 text-xs text-ink-gray-5">
        {{
          state.hours
            ? state.hours === 24
              ? __('Last 24 hours, up to now')
              : __('Last {0} days, up to now', [state.hours / 24])
            : rangeLabel(state.from, state.to)
        }}
        · {{ context.timezone }}
      </p>
    </div>

    <div
      v-if="loading && !metrics"
      role="status"
      class="rounded-lg border border-outline-gray-1 p-8 text-center text-sm text-ink-gray-5"
    >
      {{ __('Loading activity…') }}
    </div>
    <div
      v-else-if="error"
      role="alert"
      class="space-y-3 rounded-lg border border-outline-gray-1 p-6 text-sm text-ink-gray-8"
    >
      <p>{{ error }}</p>
      <Button @click="load">{{ __('Retry activity numbers') }}</Button>
    </div>
    <template v-else-if="metrics">
      <OverviewSection
        id="overview-totals"
        v-model:open="open.totals"
        :title="__('Totals')"
        :description="scopeLabel"
      >
        <div
          class="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
          :class="loading ? 'opacity-60' : ''"
          :aria-busy="loading"
        >
          <div
            v-for="tile in tiles"
            :key="tile.key"
            :data-testid="`kpi-${tile.key}`"
            class="rounded-lg bg-surface-gray-1 p-3"
          >
            <div class="flex items-center gap-1 text-xs text-ink-gray-6">
              <span
                class="size-2 shrink-0 rounded-full"
                :style="{ background: `var(${tile.color})` }"
                aria-hidden="true"
              />
              <span>{{ __(tile.label) }}</span>
              <Tooltip :text="__(tile.help)">
                <button
                  type="button"
                  class="text-ink-gray-4 hover:text-ink-gray-7"
                  :aria-label="`${__(tile.label)}: ${__(tile.help)}`"
                >
                  <LucideInfo class="size-3.5" aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
            <p
              class="mt-2 text-2xl font-semibold tabular-nums tracking-tight text-ink-gray-9"
            >
              {{ formatMetric(tile.key, metrics.totals[tile.key]) }}
            </p>
            <p v-if="tile.sub" class="mt-1 text-xs text-ink-gray-5">
              {{ tile.sub }}
            </p>
          </div>
        </div>
      </OverviewSection>

      <OverviewSection
        id="overview-trend"
        v-model:open="open.trend"
        :title="__('Trend')"
        :description="
          __('Per {0}', [grainLabels[state.granularity].toLowerCase()])
        "
      >
        <div
          role="group"
          :aria-label="__('Metrics to chart')"
          class="mb-3 flex flex-wrap gap-2"
        >
          <button
            v-for="metric in METRICS"
            :key="metric.key"
            type="button"
            :aria-pressed="state.chart.includes(metric.key)"
            class="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs"
            :class="
              state.chart.includes(metric.key)
                ? 'border-outline-gray-3 bg-surface-gray-2 text-ink-gray-9'
                : 'border-outline-gray-1 text-ink-gray-5 hover:text-ink-gray-7'
            "
            @click="toggleChart(metric.key)"
          >
            <span
              class="size-2 rounded-full"
              :style="{ background: `var(${metric.color})` }"
              aria-hidden="true"
            />
            {{ __(metric.short) }}
          </button>
        </div>
        <p
          v-if="!hasActivity"
          class="py-10 text-center text-sm text-ink-gray-5"
        >
          {{ __('No activity recorded in this range.') }}
        </p>
        <div v-else data-testid="overview-chart" class="h-72">
          <AxisChart :config="chart" />
        </div>
      </OverviewSection>

      <OverviewSection
        v-if="context.manager && state.rep === 'all' && metrics.by_rep"
        id="overview-reps"
        v-model:open="open.reps"
        :title="__('By rep')"
        :description="__('Click a rep to see only their numbers')"
      >
        <p
          v-if="!metrics.by_rep.length"
          class="py-6 text-center text-sm text-ink-gray-5"
        >
          {{ __('No CRM users found.') }}
        </p>
        <div v-else class="-mx-4 -my-4 overflow-x-auto">
          <table class="w-full whitespace-nowrap text-left text-sm">
            <thead class="bg-surface-gray-1 text-xs text-ink-gray-5">
              <tr>
                <th
                  v-for="column in columns"
                  :key="column.key"
                  :aria-sort="
                    sort.key === column.key
                      ? sort.direction === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  "
                  :class="column.key === 'full_name' ? '' : 'text-right'"
                >
                  <button
                    type="button"
                    class="inline-flex items-center gap-1 font-normal hover:text-ink-gray-8"
                    @click="sortBy(column.key)"
                  >
                    {{ __(column.label) }}
                    <span aria-hidden="true">{{
                      sort.key === column.key
                        ? sort.direction === 'asc'
                          ? '↑'
                          : '↓'
                        : ''
                    }}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in sortedReps"
                :key="row.user"
                class="cursor-pointer hover:bg-surface-gray-1"
                @click="emit('update', { rep: row.user })"
              >
                <td>
                  <button
                    type="button"
                    class="text-ink-gray-9 hover:underline"
                    @click.stop="emit('update', { rep: row.user })"
                  >
                    {{ row.full_name || row.user }}
                  </button>
                </td>
                <td
                  v-for="metric in METRICS"
                  :key="metric.key"
                  class="text-right tabular-nums"
                  :class="
                    row[metric.key] ? 'text-ink-gray-9' : 'text-ink-gray-4'
                  "
                >
                  {{ formatMetric(metric.key, row[metric.key]) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </OverviewSection>
    </template>
  </div>
</template>
<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { AxisChart, Button, Tooltip } from 'frappe-ui'
import LucideInfo from '~icons/lucide/info'
import OverviewSection from '@/components/Overview/OverviewSection.vue'
import { useActivityOverview } from '@/composables/useActivityOverview'
import {
  GRANULARITIES,
  METRICS,
  RANGE_PRESETS,
  chartConfig,
  formatDuration,
  formatMetric,
  rangeLabel,
  sortRows,
} from '@/utils/overview'

const props = defineProps({
  context: { type: Object, required: true },
  state: { type: Object, required: true },
})
const emit = defineEmits(['update'])

const { metrics, loading, error, load } = useActivityOverview(() => ({
  from: props.state.from,
  to: props.state.to,
  granularity: props.state.granularity,
  rep: props.state.rep,
  hours: props.state.hours,
}))

const open = reactive({ totals: true, trend: true, reps: true })
const sort = reactive({ key: 'emails_sent', direction: 'desc' })
const grainLabels = { day: __('Day'), week: __('Week'), month: __('Month') }
const columns = [
  { key: 'full_name', label: 'Rep' },
  ...METRICS.map((metric) => ({ key: metric.key, label: metric.short })),
]

const scopeLabel = computed(() => {
  if (!props.context.manager) return __('Your activity')
  if (props.state.rep === 'all') return __('Everyone')
  const user = props.context.users.find((u) => u.name === props.state.rep)
  return user?.full_name || props.state.rep
})

const tiles = computed(() => {
  const totals = metrics.value?.totals || {}
  return METRICS.filter((metric) => metric.key !== 'talk_time').map(
    (metric) => {
      let sub = ''
      if (metric.key === 'calls_connected') {
        const rate = totals.calls_made
          ? Math.round((100 * totals.calls_connected) / totals.calls_made)
          : null
        sub =
          __('{0} talk time', [formatDuration(totals.talk_time)]) +
          (rate == null ? '' : ` · ${rate}% ${__('of calls')}`)
      }
      return { ...metric, sub }
    },
  )
})

const hasActivity = computed(() =>
  Object.values(metrics.value?.totals || {}).some((value) => Number(value)),
)

// Resolve theme CSS variables to concrete colors for ECharts, and re-resolve
// when the theme attribute flips so lines stay legible in dark mode.
const themeTick = ref(0)
let observer
onMounted(() => {
  if (typeof MutationObserver === 'undefined') return
  observer = new MutationObserver(() => themeTick.value++)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  })
})
onBeforeUnmount(() => observer?.disconnect())
const colors = computed(() => {
  if (themeTick.value < 0) return {} // tracks theme changes
  const style = getComputedStyle(document.documentElement)
  return Object.fromEntries(
    METRICS.map((metric) => [
      metric.key,
      style.getPropertyValue(metric.color).trim() || undefined,
    ]),
  )
})

const chart = computed(() =>
  chartConfig(
    metrics.value?.buckets,
    props.state.chart,
    metrics.value?.granularity || props.state.granularity,
    colors.value,
  ),
)

const sortedReps = computed(() =>
  sortRows(metrics.value?.by_rep, sort.key, sort.direction),
)

function sortBy(key) {
  if (sort.key === key)
    sort.direction = sort.direction === 'asc' ? 'desc' : 'asc'
  else {
    sort.key = key
    sort.direction = key === 'full_name' ? 'asc' : 'desc'
  }
}

function toggleChart(key) {
  const current = props.state.chart
  const next = current.includes(key)
    ? current.filter((item) => item !== key)
    : [...current, key]
  if (next.length) emit('update', { chart: next.join(',') })
}

function changeRange(range) {
  emit(
    'update',
    range === 'custom'
      ? { range, from: props.state.from, to: props.state.to }
      : { range, from: undefined, to: undefined },
  )
}

function changeDate(field, value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value))
    emit('update', { range: 'custom', [field]: value })
}
</script>
