// A port for the pi-side bridge tests.
//
// Why not just port 0: the bridge tests hand the extension one port to probe and a
// later check needs a replacement bridge to come back on the SAME port. An
// OS-chosen ephemeral port does not survive that (observed 60848 -> 55672), so the
// harness picks a port from a fixed high range instead, and only the ones that are
// actually free here.
import net from 'node:net'

/**
 * First bindable TCP port at or above `base`.
 * @param base - lowest port to try.
 * @param tries - how many consecutive ports to attempt.
 * @returns the port, or 0 when the whole range is taken.
 */
export async function pickFreePort(base = 47_990, tries = 20) {
  for (let port = base; port < base + tries; port += 1) {
    const probe = net.createServer()
    const ok = await new Promise((resolve) => {
      probe.once('error', () => resolve(false))
      probe.listen({ host: '127.0.0.1', port }, () => resolve(true))
    })
    if (ok) {
      await new Promise((resolve) => probe.close(resolve))
      return port
    }
    probe.close()
  }
  return 0
}
