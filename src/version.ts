/**
 * The one version string the broker (`/piba/health`, `broker.json`) and the legacy
 * per-pi bridge (`/piba/config`) report.
 *
 * It used to be two hardcoded constants — `src/broker.ts` said 0.4.0 and
 * `src/bridge.ts` said 0.3.0 — and both drifted from `package.json` (0.5.0). That cost
 * a real triage step: after a service restart, `/piba/health` still answered
 * `version:"0.4.0"` and a broker running the day's code was misread as a stale process.
 * `scripts/protocol-unit.mjs` now fails if this string and `package.json` ever disagree,
 * so bump the version in `package.json` and here together.
 */
export const VERSION = '0.6.0'
