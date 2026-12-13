<template>
  <!-- Says that an AI result came from a fallback model (or, in the planner, from no model at all). -->
  <WarnNote :text="fallback ? fallbackText(fallback, what) : null" />
</template>

<script setup lang="ts">
import type { AiFallback } from '@/types'
import { fallbackText } from '@/utils/aiModel'
import WarnNote from './WarnNote.vue'

withDefaults(defineProps<{
  fallback?: AiFallback | null
  /** The result, as the subject of the sentence: "This plan", "These highlights". */
  what?: string
}>(), { what: 'This' })
</script>
