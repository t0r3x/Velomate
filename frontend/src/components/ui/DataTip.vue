<template>
  <!-- The app's data tooltip, as in the header: teleported, so no card clips it. Placed under
       the element hovered, or above it when it would run off the bottom of the window. -->
  <Teleport to="body">
    <div
      v-if="tip" ref="el" class="trend-tooltip ride-tooltip"
      :style="{ left: `${pos.left}px`, top: `${pos.top}px`, visibility: placed ? 'visible' : 'hidden' }"
    >
      <div class="tt-date">{{ tip.title }}</div>
      <div v-for="(row, i) in tip.rows" :key="i" class="tt-row" :class="{ 'is-warn-row': row.warn }">
        <i v-if="row.icon" class="fa-solid tt-icon" :class="[row.icon, { 'tt-icon--warn': row.warn, 'tt-icon--muted': row.muted }]"></i>
        <span>{{ row.text }}</span>
      </div>
      <div v-if="tip.foot" class="tt-foot">{{ tip.foot }}</div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useDataTip } from '@/composables/useDataTip'

const { tip } = useDataTip()
const el = ref<HTMLElement | null>(null)
const pos = ref({ left: 0, top: 0 })
const placed = ref(false)

/** Distance kept from the element and from the window's edges (px). */
const GAP = 8

watch(tip, async t => {
  placed.value = false
  if (!t) return
  pos.value = { left: t.anchor.left, top: t.anchor.bottom + GAP }
  await nextTick()
  const box = el.value?.getBoundingClientRect()
  if (!box) return
  const left = Math.max(GAP, Math.min(t.anchor.left, window.innerWidth - box.width - GAP))
  const below = t.anchor.bottom + GAP
  const top = below + box.height <= window.innerHeight - GAP ? below : Math.max(GAP, t.anchor.top - GAP - box.height)
  pos.value = { left, top }
  placed.value = true
})
</script>
