export const BROWSER_ACTIONS_MAX = 10_000;
export const SCENARIO_STEPS_MAX = 2_000;
export const MAX_AGENT_STEP_LIMIT = 12_000;
export const VIEWPORT_WIDTH_MIN = 320;
export const VIEWPORT_WIDTH_MAX = 2560;
export const VIEWPORT_HEIGHT_MIN = 320;
export const VIEWPORT_HEIGHT_MAX = 1600;

export function assertBrowserActionCount(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > BROWSER_ACTIONS_MAX) {
    throw new Error(`browser action count must be in [0, ${BROWSER_ACTIONS_MAX}]`);
  }
}
