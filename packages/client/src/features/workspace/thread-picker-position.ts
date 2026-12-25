/** Gap, in px, the thread picker keeps from each viewport edge. */
export const PICKER_MARGIN = 8

/**
 * Left edge (px) for a fixed panel that opens under a trigger: the trigger's own left edge when the panel fits,
 * otherwise pulled back so the panel ends `PICKER_MARGIN` before the right edge. Never left of the margin.
 */
export function clampPickerLeft(triggerLeft: number, panelWidth: number, viewportWidth: number): number {
  const maxLeft = viewportWidth - panelWidth - PICKER_MARGIN
  return Math.max(PICKER_MARGIN, Math.min(triggerLeft, maxLeft))
}
