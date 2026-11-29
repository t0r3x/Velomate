import { ref } from 'vue'

/**
 * The app's data tooltip (`.trend-tooltip.ride-tooltip` in premium.css), for places that build
 * their content on the fly: one shared instance, rendered by `DataTip.vue`, placed under the
 * element hovered (above it when there is no room below; DataTip measures that). The header
 * has its own copy of the same markup.
 */
export interface DataTipRow { icon?: string; text: string; warn?: boolean; muted?: boolean }
export interface DataTipContent { title: string; rows: DataTipRow[]; foot?: string }
export interface DataTipAnchor { left: number; top: number; bottom: number }

const tip = ref<(DataTipContent & { anchor: DataTipAnchor }) | null>(null)

export function useDataTip() {
  function show(target: Element, content: DataTipContent) {
    const r = target.getBoundingClientRect()
    tip.value = { ...content, anchor: { left: r.left, top: r.top, bottom: r.bottom } }
  }
  function hide() { tip.value = null }
  return { tip, show, hide }
}
