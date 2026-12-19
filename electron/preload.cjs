// Exposes a tiny, safe bridge so the web app can tell it's running inside the
// Poyse AI desktop shell (and therefore may offer Granola-style system-audio
// capture). See src/lib/platform.ts (isDesktop) and SystemAudioSource.
const { contextBridge, ipcRenderer } = require('electron')

// Buffer OAuth tokens that arrive (via the poyse:// deep link) before the app's
// auth listener has registered, and replay them on registration — avoids a race
// where the deep link lands before React mounts.
let bufferedTokens = null
const authCallbacks = []
ipcRenderer.on('poyse:auth-tokens', (_e, tokens) => {
  if (authCallbacks.length) {
    for (const cb of authCallbacks) cb(tokens)
  } else {
    bufferedTokens = tokens // no listener yet → replay on registration
  }
})

contextBridge.exposeInMainWorld('poyse', {
  desktop: true,
  platform: process.platform,
  // Granola-style in-call overlay controls (see electron/main.cjs).
  openOverlay: (meetingId) => ipcRenderer.invoke('overlay:open', meetingId),
  closeOverlay: () => ipcRenderer.send('overlay:close'),
  // The overlay panel hugs its content: the renderer reports its height and
  // main resizes the (frosted, top-centered) window to match.
  overlayResize: (height, width) => ipcRenderer.send('overlay:resize', Number(height) || 0, Number(width) || 0),
  // From the floating "Meeting detected" prompt: bring up the main window on
  // the live meeting with capture auto-starting, and close the prompt.
  // opts.discreet: keep the main window hidden and float only the compact
  // overlay (Granola-style) — see main.cjs → app:openMeeting.
  openMeeting: (meetingId, opts) => ipcRenderer.invoke('app:openMeeting', meetingId, opts || {}),
  // Live meeting page → tray: is incognito capture running, for which meeting.
  setCaptureState: (state) => ipcRenderer.send('capture:state', state),
  // Overlay/tray → live meeting page: stop the running capture.
  stopCapture: () => ipcRenderer.send('capture:stop'),
  onCaptureStop: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('poyse:capture-stop', handler)
    return () => ipcRenderer.removeListener('poyse:capture-stop', handler)
  },
  // Float a small self-dismissing notice (e.g. "Your notes are ready") over
  // whatever app has focus. { title, body, path }.
  notify: (ctx) => ipcRenderer.invoke('notice:show', ctx),
  // Show the main window on an in-app path (from a notice's Open button).
  openPath: (p) => ipcRenderer.invoke('app:openPath', p),
  // Fully restart the app so a just-granted macOS permission takes effect;
  // resumePath (in-app path) is where the restarted app lands.
  relaunch: (resumePath) => ipcRenderer.invoke('app:relaunch', resumePath || ''),
  // macOS Screen & System Audio Recording — the one grant behind loopback audio.
  // { status: 'granted'|'denied'|'not-determined'|'restricted'|'unknown',
  //   needsRelaunch } — granted after launch only applies at the next launch.
  screenPermission: () => ipcRenderer.invoke('perm:screen'),
  // Show the system prompt (once per install); resumePath is remembered so a
  // restart — ours, or macOS's "Quit & Reopen" — comes back into the call.
  requestScreenPermission: (resumePath) => ipcRenderer.invoke('perm:requestScreen', resumePath || ''),
  // Drop the stale macOS grant (ad-hoc rebuilds pin it to the old binary) and
  // relaunch, so the permission can be asked fresh. Resolves false if it failed.
  resetScreenPermission: (resumePath) => ipcRenderer.invoke('perm:resetScreen', resumePath || ''),
  requestMicPermission: () => ipcRenderer.invoke('perm:mic'),
  // Open System Settings on the relevant privacy pane ('screen' | 'microphone').
  openPrivacySettings: (which) => ipcRenderer.invoke('perm:openSettings', which || 'screen'),
  // Push today's upcoming calendar meetings for the tray/menubar glance.
  setUpcoming: (list) => ipcRenderer.send('tray:upcoming', Array.isArray(list) ? list : []),
  // Float the "Meeting detected" prompt from the app itself — the calendar
  // sweep uses this to prompt BEFORE a scheduled call starts (Granola-style),
  // passing the event's subject, join link and (if synced) meeting id.
  showDetected: (ctx) => ipcRenderer.invoke('detect:show', ctx),
  expand: () => ipcRenderer.send('app:expand'),
  // Open a URL in the user's real browser — used for OAuth (calendar/connectors)
  // so the flow isn't trapped in an app window with no way back.
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  // Overlay hotkeys pressed while another app (the call) has focus — main
  // forwards the action name ('ask' | 'pin' | 'why' | 'dismiss' | 'translate'
  // | 'hide' | 'prev' | 'next'). Returns an unsubscribe function.
  onOverlayKey: (cb) => {
    const handler = (_e, action) => cb(String(action || ''))
    ipcRenderer.on('poyse:overlay-key', handler)
    return () => ipcRenderer.removeListener('poyse:overlay-key', handler)
  },
  // Register a callback for OAuth tokens handed back from the browser via the
  // poyse:// deep link. Replays any token buffered before registration.
  onAuthTokens: (cb) => {
    authCallbacks.push(cb)
    // Deliver-once: clear after replay so a React remount (e.g. StrictMode
    // double-mount) doesn't re-fire stale tokens into setSession.
    if (bufferedTokens) {
      const t = bufferedTokens
      bufferedTokens = null
      cb(t)
    }
  },
})
