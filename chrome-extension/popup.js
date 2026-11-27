/** Popup: shows the link state and lets you decide what pi may touch. */

const el = {
  dot: document.getElementById('dot'),
  state: document.getElementById('state'),
  broker: document.getElementById('broker'),
  followed: document.getElementById('followed'),
  opened: document.getElementById('opened'),
  hint: document.getElementById('hint'),
  error: document.getElementById('error'),
  control: document.getElementById('control'),
  reconnect: document.getElementById('reconnect'),
  follow: document.getElementById('follow'),
  unfollow: document.getElementById('unfollow'),
  closeTabs: document.getElementById('close-tabs'),
  log: document.getElementById('log'),
  diagnose: document.getElementById('diagnose'),
  openPanel: document.getElementById('openPanel'),
  devtools: document.getElementById('devtools'),
  approvals: document.getElementById('approvals'),
  devtoolsStatus: document.getElementById('devtools-status'),
  devtoolsNote: document.getElementById('devtools-note'),
  trustedInput: document.getElementById('trusted-input'),
}

let status = null

async function send(action, value) {
  const response = await chrome.runtime.sendMessage({ piba: 'popup', action, value })
  if (!response || response.ok !== true) {
    const message = response?.error?.message || response?.error || 'the extension worker did not answer'
    showError(String(message))
  }
  return response
}

function showError(message) {
  el.error.hidden = false
  el.error.textContent = message
}

function render(next) {
  status = next
  const connected = next.connected === true
  const piCount = Number(next.piCount ?? 0)
  el.dot.className = `dot ${connected ? 'on' : next.lastError ? 'err' : ''}`
  el.state.textContent = connected
    ? (piCount > 1 ? `linked for ${piCount} pi sessions` : 'linked to pi')
    : 'not linked'
  el.state.className = `state ${connected ? 'on' : 'off'}`
  // The broker, not one pi: every pi reaches this browser through that one link.
  el.broker.textContent = connected
    ? `127.0.0.1:${next.broker?.bridgePort ?? '-'}`
    : (next.ports || []).join(' or ')
  el.followed.textContent = next.followed === null || next.followed === undefined
    ? 'none'
    : `#${next.followed}${next.opened?.includes(next.followed) ? ' (opened by pi)' : ''}${next.followedBy ? ` by ${next.followedBy}` : ''}`
  el.opened.textContent = String((next.opened || []).length)
  el.control.checked = next.controlEnabled !== false
  el.trustedInput.checked = next.trustedInputEnabled === true
  renderApprovals(next.approvals || [])
  renderDevTools(next.devtools)
  el.hint.textContent = connected
    ? (piCount > 1
      ? `These pi sessions share one browser: one followed tab (${piCount} pi drive the same tab), and closing tabs covers every tab pi opened.`
      : 'pi can now read and drive the followed tab. Use /piba in pi for the same information.')
    : 'Start the piba broker (net start piba-broker, or npm run broker) and load pi, then press Reconnect now.'
  if (!next.lastError) el.error.hidden = true
  else showError(String(next.lastError))
}

/**
 * Show what the debugger session holds: attached tabs and how much they have
 * recorded, so "read the network" returning nothing can be told apart from a
 * session that never started.
 * @param {object|undefined} state - the devtools state from the worker.
 * @returns {void}
 */
function renderDevTools(state) {
  if (state === undefined || state.supported !== true) {
    el.devtoolsNote.textContent = 'This browser has no chrome.debugger, so developer tools are unavailable.'
    return
  }
  if (state.attached !== true) {
    el.devtoolsNote.textContent = el.devtools.checked
      ? 'No debugger session yet: it attaches the first time pi uses one of those tools.'
      : 'Off means pi has to ask before each of those calls: an Approve button appears here and in the side panel, and a request nobody answers is refused after two minutes.'
    return
  }
  const captures = state.captures || []
  el.devtoolsNote.textContent = `Attached to tab ${state.tabId}. ${captures.map((c) => `tab ${c.tabId}: ${c.requests} requests, ${c.console} console entries (generation ${c.generation})`).join('; ')}. Chrome cannot open its own DevTools on that tab until the session ends.`
}

/**
 * Render the calls waiting for a decision, with the buttons that answer them.
 * @param {Array<{id: string, name: string, summary: string, at: number}>} list - pending approvals.
 * @returns {void}
 */
function renderApprovals(list) {
  el.approvals.textContent = ''
  if (list.length === 0) return
  const heading = document.createElement('p')
  heading.className = 'hint'
  heading.textContent = 'pi is waiting for your decision:'
  el.approvals.appendChild(heading)
  for (const entry of list) {
    const row = document.createElement('div')
    const text = document.createElement('p')
    text.textContent = entry.summary
    row.appendChild(text)
    for (const [action, label] of [['approve', 'Approve'], ['refuse', 'Refuse']]) {
      const button = document.createElement('button')
      button.textContent = label
      button.addEventListener('click', async () => {
        await send(action, entry.id)
        await refresh()
      })
      row.appendChild(button)
    }
    el.approvals.appendChild(row)
  }
}

async function refresh() {
  try {
    const response = await send('status')
    if (response && response.ok === true) {
      render(response)
      return
    }
    // popup.html ships with the literal text "checking...". A failed fetch has to be
    // visible, or the popup looks like it is still trying forever.
    el.dot.className = 'dot err'
    el.state.textContent = 'worker did not answer'
  } catch (error) {
    el.dot.className = 'dot err'
    el.state.textContent = 'no extension worker'
    showError(String((error && error.message) || error))
  }
}

el.reconnect.addEventListener('click', async () => {
  await send('reconnect')
  setTimeout(refresh, 700)
})

el.follow.addEventListener('click', async () => {
  await send('follow')
  await refresh()
})

el.unfollow.addEventListener('click', async () => {
  await send('unfollow')
  await refresh()
})

el.closeTabs.addEventListener('click', async () => {
  const response = await send('close-tabs')
  if (response?.ok === true) el.hint.textContent = response.text
  await refresh()
})

el.control.addEventListener('change', async () => {
  const response = await send('toggle', el.control.checked)
  if (response?.ok === true) el.hint.textContent = response.controlEnabled
    ? 'pi may control pages. Turn this off to block every page action.'
    : 'pi is blocked from controlling pages. Snapshots and screenshots fail too, and any debugger session is released.'
})

el.devtools.addEventListener('change', async () => {
  const response = await send('toggle-devtools', el.devtools.checked)
  if (response?.ok === true) {
    renderDevTools(response.devtools)
    el.hint.textContent = response.devtoolsEnabled
      ? 'pi may use developer tools without asking again: page scripts, element and CSS edits, captured network traffic.'
      : 'pi must ask before each developer-tools call, and any running debugger session was released.'
  }
})

el.trustedInput.addEventListener('change', async () => {
  const response = await send('toggle-trusted-input', el.trustedInput.checked)
  if (response?.ok === true) {
    if (response.trustedInputEnabled !== undefined) el.trustedInput.checked = response.trustedInputEnabled === true
    el.hint.textContent = response.trustedInputEnabled
      ? 'pi may send real keyboard and mouse input through the debugger: pages see it as trusted input.'
      : 'pi sends synthetic page events again, which pages can tell from real input.'
  }
})

el.devtoolsStatus.addEventListener('click', async () => {
  await refresh()
})

// Diagnostics: the service worker keeps a ring of what the connection attempt
// did (port discovery, socket, hello). Without it a failed link is a black box.
async function refreshLog() {
  const response = await send('log', 40)
  if (response?.ok !== true) return
  const lines = response.lines || []
  if (lines.length === 0) {
    el.log.style.display = 'none'
    return
  }
  el.log.style.display = 'block'
  el.log.textContent = lines.join('\n')
  el.log.scrollTop = el.log.scrollHeight
}

el.diagnose.addEventListener('click', async () => {
  el.log.style.display = 'block'
  el.log.textContent = `checking the pi bridge ports ${(status?.ports || []).join('-') || '(probing)'} and the websocket …`
  await send('diagnose')
  await refreshLog()
  setTimeout(refresh, 900)
})

el.openPanel.addEventListener('click', async () => {
  try {
    if (!chrome.sidePanel || typeof chrome.sidePanel.open !== 'function') {
      showError('this browser cannot open the side panel from the popup: use the side-panel button in the toolbar')
      return
    }
    const win = await chrome.windows.getCurrent()
    await chrome.sidePanel.open({ windowId: win.id })
    window.close()
  } catch (error) {
    showError(`could not open the side panel: ${String((error && error.message) || error)}`)
  }
})

void refresh()
void refreshLog()
// Approvals arrive while the popup is open (a tool call can block on them), so
// keep the state live instead of showing whatever was true when it opened.
setInterval(() => {
  void refresh()
}, 1500)
