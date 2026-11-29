<template>
  <!-- Bring in a route from elsewhere: one of the athlete's Garmin courses, or a GPX file. It
       becomes a saved route, measured like any other (highlights, surface, effort, training fit). -->
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div v-if="open" class="confirm-overlay" @mousedown.self="close" @keydown.esc="close">
        <div ref="panel" class="confirm-dialog glass-panel rp-import" role="dialog" aria-modal="true" aria-labelledby="rp-import-title">
          <div id="rp-import-title" class="confirm-header">
            <i class="fa-solid fa-file-import" style="color: rgba(var(--primary-rgb), 1);"></i>
            <span>Import a route</span>
          </div>

          <div class="rp-import-type">
            <span class="rp-check-title">Bike type</span>
            <div class="rp-seg" role="radiogroup" aria-label="Bike type">
              <button
                v-for="t in TYPES" :key="t.id" type="button" role="radio" :aria-checked="type === t.id"
                class="rp-seg-btn" :class="{ 'is-active': type === t.id }" @click="type = t.id"
              >{{ t.label }}</button>
            </div>
            <p class="rp-check-hint">Decides which highlights count and how the riding time is estimated. A Garmin course keeps its own type when it has one.</p>
          </div>

          <section class="rp-import-section">
            <h3 class="rp-check-title">GPX file</h3>
            <label class="btn btn-secondary btn-sm rp-import-file" :class="{ 'is-disabled': working }">
              <i v-if="working === 'gpx'" class="fa-solid fa-spinner fa-spin"></i>
              Choose a GPX file
              <input type="file" accept=".gpx,application/gpx+xml" :disabled="!!working" @change="onFile" />
            </label>
          </section>

          <section class="rp-import-section">
            <h3 class="rp-check-title">From Garmin Connect</h3>
            <p v-if="loading" class="rp-check-hint"><i class="fa-solid fa-spinner fa-spin"></i> Loading your courses…</p>
            <p v-else-if="loadError" class="rp-check-hint">{{ loadError }}</p>
            <p v-else-if="!courses.length" class="rp-check-hint">No courses in your Garmin account.</p>
            <template v-else>
              <input v-model="filter" type="search" class="rp-input" placeholder="Search your courses" aria-label="Search your Garmin courses" />
              <ul class="rp-import-list">
                <li v-for="c in shown" :key="c.courseId">
                  <span class="rp-import-name">{{ c.name }}</span>
                  <span class="rp-import-meta">{{ c.distanceKm.toFixed(1) }} km · {{ c.elevationUp }} m up<template v-if="c.createdAt"> · {{ dateOf(c.createdAt) }}</template></span>
                  <span v-if="c.imported" class="rp-import-done"><i class="fa-solid fa-check"></i> Saved</span>
                  <button
                    v-else type="button" class="btn btn-secondary btn-sm" :disabled="!!working"
                    @click="importCourse(c.courseId)"
                  >
                    <i v-if="working === c.courseId" class="fa-solid fa-spinner fa-spin"></i>
                    Import
                  </button>
                </li>
              </ul>
            </template>
          </section>

          <p v-if="error" class="rp-error" role="alert"><i class="fa-solid fa-triangle-exclamation"></i> {{ error }}</p>

          <div class="confirm-actions">
            <button type="button" class="btn btn-secondary btn-sm" @click="close">Close</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { GarminCourseSummary, RouteType } from '@/types'
import { getGarminCoursesForImport, apiErrorText } from '@/api/client'
import { ROUTE_TYPES } from '@/utils/routes'
import { useRoutesStore } from '@/stores/routes.store'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: []; imported: [name: string] }>()
const store = useRoutesStore()

const TYPES = ROUTE_TYPES.map(t => ({ id: t.id, label: t.label }))
const type = ref<RouteType>(store.type)

const courses = ref<Array<GarminCourseSummary & { imported: boolean }>>([])
const loading = ref(false)
const loadError = ref<string | null>(null)
const filter = ref('')
const working = ref<string | null>(null)
const error = ref<string | null>(null)

/** At most this many courses listed at once; the search finds the rest. */
const LIST_MAX = 40
const shown = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return (q ? courses.value.filter(c => c.name.toLowerCase().includes(q)) : courses.value).slice(0, LIST_MAX)
})

const dateOf = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

async function loadCourses() {
  loading.value = true
  loadError.value = null
  try {
    courses.value = (await getGarminCoursesForImport()).courses
  } catch (err) {
    loadError.value = apiErrorText(err) ?? 'Your Garmin courses could not be loaded.'
  } finally {
    loading.value = false
  }
}

async function importCourse(courseId: string) {
  error.value = null
  working.value = courseId
  // The course's own type wins unless the athlete changed the choice here.
  const result = await store.importGarmin(courseId, type.value !== store.type ? type.value : undefined)
  working.value = null
  if (!result.ok) { error.value = result.error ?? 'The course could not be imported.'; return }
  courses.value = courses.value.map(c => (c.courseId === courseId ? { ...c, imported: true } : c))
  emit('imported', result.name ?? 'Route')
}

async function onFile(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  error.value = null
  working.value = 'gpx'
  const result = await store.importGpx(file, type.value)
  working.value = null
  if (!result.ok) { error.value = result.error ?? 'The file could not be imported.'; return }
  emit('imported', result.name ?? file.name)
}

function close() {
  if (working.value) return
  emit('close')
}

const panel = ref<HTMLElement | null>(null)
watch(() => props.open, async open => {
  if (!open) return
  error.value = null
  type.value = store.type
  void loadCourses()
  await nextTick()
  panel.value?.querySelector<HTMLButtonElement>('.rp-seg-btn.is-active')?.focus()
})
</script>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(4px);
  padding: 1rem;
}
.confirm-dialog {
  width: 100%;
  max-width: 480px;
  max-height: calc(100dvh - 2rem);
  overflow-y: auto;
  padding: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.confirm-header {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  font-size: 1.05rem;
  font-weight: 600;
  color: var(--text-primary);
}
.confirm-actions { display: flex; gap: 0.5rem; justify-content: flex-end; }
.rp-import-type, .rp-import-section { display: flex; flex-direction: column; gap: 0.45rem; }
.rp-import-section h3 { margin: 0; }
.rp-import-type .rp-check-hint { margin: 0; }
.rp-import-file { position: relative; align-self: flex-start; cursor: pointer; }
.rp-import-file input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.rp-import-file.is-disabled { opacity: 0.5; pointer-events: none; }
.rp-import-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.3rem; max-height: 260px; overflow-y: auto; }
.rp-import-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-areas: 'name action' 'meta action';
  align-items: center;
  gap: 0.1rem 0.75rem;
  padding: 0.5rem 0.75rem;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
}
.rp-import-name { grid-area: name; font-size: 0.82rem; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rp-import-meta { grid-area: meta; font-family: var(--font-numeric); font-size: 0.72rem; color: var(--text-muted); }
.rp-import-list li > .btn, .rp-import-done { grid-area: action; }
.rp-import-done { font-size: 0.75rem; color: var(--text-muted); }
.confirm-fade-enter-active, .confirm-fade-leave-active { transition: opacity 0.18s ease; }
.confirm-fade-enter-from, .confirm-fade-leave-to { opacity: 0; }
</style>
