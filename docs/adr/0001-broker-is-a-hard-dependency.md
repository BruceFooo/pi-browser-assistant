# The piba broker is a hard dependency

Every pi session used to be able to run its own loopback bridge (each pi bound one of
`BRIDGE_PORTS` 47860-47867 and the extension kept one socket per port). That made a
browser look like N browsers: N followed tabs, N tab-ownership sets, and a panel
switcher to pick which pi a click acted on. We decided pi never binds a bridge of its
own: `src/broker.ts` (service `piba-broker`, session port 47870) is the only process
that talks to the extension, and a pi whose broker is down simply has no browser and
is told to start it (`net start piba-broker`).

Rejected: keeping the direct bridge as an emergency fallback. It was the same code
path twice, it silently reintroduced the multi-browser behaviour whenever the service
was stopped, and the "emergency" path had never been used in anger.

Consequence: `BrowserBridge` on the pi side is a thin client of `SessionLink`, not a
server. Tests and scripts (`transport-unit`, `bridge-smoke`, `e2e-chrome`,
`diag-extension`) start a broker on throwaway ports instead of letting a pi bind one.
