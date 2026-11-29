<template>
  <!-- A route's surface as swatches with shares. The same component on the card and under the
       elevation profile, fed by the same numbers (surfaceShares), so the two always agree. -->
  <span class="rp-surface-legend" :aria-label="summary">
    <span v-for="l in items" :key="l.code" class="rp-surface-key">
      <span class="rp-surface-swatch" :class="`is-${l.code}`"></span>{{ l.label }} {{ l.share }}%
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
