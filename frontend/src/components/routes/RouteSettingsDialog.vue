<template>
  <!-- The planner's own settings, behind the gear in its header: choices that hold for every
       generation rather than for one request. Saved as they change, with the form. -->
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div v-if="open" class="confirm-overlay" @mousedown.self="emit('close')" @keydown.esc="emit('close')">
        <div ref="panel" class="confirm-dialog glass-panel rp-settings" role="dialog" aria-modal="true" aria-labelledby="rp-settings-title">
          <div id="rp-settings-title" class="confirm-header">
            <i class="fa-solid fa-gear" style="color: rgba(var(--primary-rgb), 1);"></i>
            <span>Route planner settings</span>
          </div>

          <!-- A slider like the distance: up to ten routes. -->
          <div class="rp-settings-field">
            <label class="rp-check-title" for="rp-count">AI routes per generation, at most</label>
            <div class="rp-distance">
              <input
                id="rp-count" v-model.number="store.count" type="range" class="rp-range"
                min="1" :max="store.limits.maxCount" step="1"
              />
              <span class="rp-count-num">{{ store.count }}</span>
            </div>
            <p class="rp-check-hint">
              Fewer come back when the area or your wishes leave fewer different rides, or when two
              would ride the same roads. Garmin's own popular loops come on top. More routes take
              longer: every one is routed and checked one by one, so above four it takes a few minutes.
            </p>
          </div>

          <!-- How old a highlight may get: in the list along the way, on the map and on the profile. -->
          <div class="rp-settings-field">
            <label class="rp-check-title" for="rp-stale-months">Outdated highlights</label>
            <p class="rp-check-hint">
              A highlight nobody has added a tip or photo to on Komoot for this long gets a warning:
              the path may have changed or be closed. Not when you rode past it yourself since.
            </p>
            <span class="rp-settings-months">
              After
              <input
                id="rp-stale-months" type="number" inputmode="numeric" class="rp-input" min="1" max="60" step="1"
                :value="store.staleMonths" @change="setStale"
              />
              months
            </span>
            <label class="rp-check rp-settings-sub">
              <input v-model="store.hideStale" type="checkbox" />
              <span class="rp-check-text">
                <span class="rp-check-title">Leave them out</span>
                <span class="rp-check-hint">
                  New routes are not built through them, and the map, the profile and the list do not
                  show them. Their age is looked up while routes are made, so the first time around a
                  start takes a little longer. Off, the AI still knows which ones are quiet and only
                  uses them when a direction has nothing else.
                </span>
              </span>
            </label>
          </div>

          <!-- Which router's line is preferred where Garmin's and Komoot's differ. -->
          <div class="rp-settings-field">
            <span id="rp-routing-label" class="rp-check-title">Roads between the highlights</span>
            <div class="rp-seg" role="radiogroup" aria-labelledby="rp-routing-label">
              <button
                v-for="r in ROUTING" :key="r.id" type="button" role="radio" :aria-checked="store.routing === r.id"
                class="rp-seg-btn" :class="{ 'is-active': store.routing === r.id }" @click="store.routing = r.id"
              >{{ r.label }}</button>
            </div>
            <p class="rp-check-hint">{{ ROUTING.find(r => r.id === store.routing)?.hint }}</p>
          </div>

          <label class="rp-check">
            <input v-model="store.spread" type="checkbox" />
            <span class="rp-check-text">
              <span class="rp-check-title">Spread over directions</span>
              <span class="rp-check-hint">
                When your wishes name a place or a direction, every route goes there. With this on,
                one route follows your wishes and the others head out in other directions.
              </span>
            </span>
          </label>

          <label class="rp-check">
            <input v-model="store.adventure" type="checkbox" />
            <span class="rp-check-text">
              <span class="rp-check-title">Adventure mode</span>
              <span class="rp-check-hint">
                Steers away from roads you have ridden and from your saved routes. The first time it
                fetches the GPS tracks of your rides from Garmin, which takes a little while.
              </span>
            </span>
          </label>

          <div class="confirm-actions">
            <button type="button" class="btn btn-primary btn-sm" @click="emit('close')">Done</button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useRoutesStore } from '@/stores/routes.store'
import type { RoutingPreference } from '@/types'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()
const store = useRoutesStore()

/**
 * Komoot's highlights choose where a route goes either way; this is about the roads in between.
 * The hint of the chosen one is shown, since it also covers editing and reversing a saved route.
 */
const ROUTING: Array<{ id: RoutingPreference; label: string; hint: string }> = [
  {
    id: 'garmin', label: 'Prefer Garmin',
    hint: 'Garmin\'s popular roads take you from highlight to highlight. Where Komoot\'s road between two highlights passes clearly more other highlights on the way (or, off-road, clearly more unpaved), that stretch is Komoot\'s. Editing a saved route asks Garmin first.'
  },
  {
    id: 'komoot', label: 'Prefer Komoot',
    hint: 'Komoot\'s roads take you from highlight to highlight. Where Garmin\'s road between two highlights passes clearly more other highlights on the way (or, off-road, clearly more unpaved), that stretch is Garmin\'s. Editing a saved route asks Komoot first.'
  },
  {
    id: 'both', label: 'Both',
    hint: 'Garmin and Komoot both draw the road between every two highlights, and the one that passes more other highlights on the way (or, off-road, more unpaved) is used. Garmin\'s only wins a tie. Editing a saved route asks Komoot first.'
  }
]

/** Whole months, 1-60 (what the backend keeps); anything else falls back to the value it had. */
function setStale(e: Event) {
  const input = e.target as HTMLInputElement
  const months = Math.round(Number(input.value))
  if (!Number.isFinite(months) || months < 1 || months > 60) { input.value = String(store.staleMonths); return }
  input.value = String(months)
  store.staleMonths = months
}

const panel = ref<HTMLElement | null>(null)
watch(() => props.open, async open => {
  if (!open) return
  await nextTick()
  panel.value?.querySelector<HTMLInputElement>('input')?.focus()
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
  max-width: 400px;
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
.rp-settings-field { display: flex; flex-direction: column; gap: 0.35rem; }
.rp-settings-field .rp-check-hint { margin: 0 0 0.25rem; }
/* Three choices in a 400px dialog: less side padding than the form's bike types. */
.rp-settings-field .rp-seg-btn { padding: 0.5rem 0.5rem; white-space: nowrap; }
.rp-settings-months { display: inline-flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; color: var(--text-secondary); }
.rp-settings-months .rp-input { width: 4.5rem; }
.rp-settings-sub { margin-top: 0.75rem; }
.confirm-fade-enter-active, .confirm-fade-leave-active { transition: opacity 0.18s ease; }
.confirm-fade-enter-from, .confirm-fade-leave-to { opacity: 0; }
</style>
