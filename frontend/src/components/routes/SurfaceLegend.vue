<template>
  <!-- A route's surface with shares, each with a short piece of line as the map draws it (colour
       and pattern). The same component on the card and under the elevation profile, fed by the
       same numbers (surfaceShares), so the two always agree. -->
  <span class="rp-surface-legend" :aria-label="summary">
    <span v-for="l in items" :key="l.code" class="rp-surface-key">
      <svg class="rp-surface-sample" viewBox="0 0 20 8" aria-hidden="true">
        <line x1="2" y1="4" x2="18" y2="4" :class="`is-surf-${l.code}`" />
      </svg>{{ l.label }} {{ l.share }}%
    </span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { PlannedRoute } from '@/types'
import { surfaceShares } from '@/utils/routes'

const props = defineProps<{ route: PlannedRoute }>()

const items = computed(() => surfaceShares(props.route) ?? [])
const summary = computed(() => `Surface: ${items.value.map(l => `${l.share}% ${l.label.toLowerCase()}`).join(', ')}`)
</script>
