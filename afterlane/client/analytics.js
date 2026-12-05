import { inject } from '/@vercel/analytics/index.mjs';

/**
 * Initialize Vercel Web Analytics
 * Call this once when the app loads
 */
export function initAnalytics() {
  inject();
}
