import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getRideReview, postRideReview } from '@/api/client'
import type { RideReviewState, TrendSnapshot } from '@/types'

/**
 * The coach's view on the Trend card: where your form is, which way it is heading, what is going well.
 *
 * Asked for by the athlete and kept by the backend, so opening the panel shows the last view
 * without spending AI quota. It changes nothing about the plan.
 */
export const useReviewStore = defineStore('review', () => {
  const state      = ref<RideReviewState | null>(null)
  const generating = ref(false)
  const error      = ref<string | null>(null)

  async function fetch() {
    try {
      state.value = await getRideReview()
    } catch (err) {
      console.warn('[Coach view] fetch failed:', err)
    }
  }

  async function generate(trend: TrendSnapshot) {
    generating.value = true
    error.value = null
    try {
      state.value = await postRideReview(trend)
    } catch (err: any) {
      error.value = err?.details ?? 'Could not reach the backend.'
    } finally {
      generating.value = false
    }
  }

  return { state, generating, error, fetch, generate }
})
