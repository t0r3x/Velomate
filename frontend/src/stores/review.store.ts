import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getRideReview } from '@/api/client'
import type { RideReviewState } from '@/types'

/**
 * The coach's view on the Trend card: how you are doing as a rider over the months.
 *
 * Written by the coach in the same call as the plan (or free suggestion), so there is nothing to
 * ask for: this only reads the last one, again whenever the plan has been updated.
 */
export const useReviewStore = defineStore('review', () => {
  const state = ref<RideReviewState | null>(null)

  async function fetch() {
    try {
      state.value = await getRideReview()
    } catch (err) {
      console.warn('[Coach view] fetch failed:', err)
    }
  }

  return { state, fetch }
})
