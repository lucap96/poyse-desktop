// Poyse AI desktop shell (Granola-style). A thin Electron wrapper around the
// existing Poyse AI web app whose ONLY job is to grant the renderer something a
// browser can't have: the machine's LOOPBACK (system) audio — everything you
// hear, i.e. the far side of any Teams/Zoom/Meet call — so we can transcribe it
// locally with no bot and nothing visible to the other participants.
//
// The magic is setDisplayMediaRequestHandler({ audio: 'loopback' }) (Electron
// 30+). When the web app calls getDisplayMedia (see SystemAudioSource), we hand
// it loopback audio directly — no picker, no screen actually used. On macOS this
// relies on Screen Recording permission (ScreenCaptureKit under the hood).
const { app, BrowserWindow, session, desktopCapturer, shell, ipcMain, screen, Notification, Tray, Menu, nativeImage, systemPreferences, clipboard, globalShortcut } = require('electron')
const path = require('path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')

app.setName('Poyse AI')
// Windows requires an explicit AppUserModelID or Notification() is silently
// dropped (the "Meeting detected" toast). Must match electron-builder's appId.
if (process.platform === 'win32') app.setAppUserModelId('ai.poyse.desktop')
// electron-builder's appId — the identity macOS TCC files our permissions under.
const BUNDLE_ID = 'ai.poyse.desktop'
// macOS 14.2+: Chromium (Electron ≥ 39) captures "system audio" through a
// CoreAudio process tap by default. That is its OWN TCC permission ("System
// Audio Recording Only", kTCCServiceAudioCapture) on top of the Screen &
// System Audio Recording grant getSources() already needs — two prompts per
// install, and the audio one has no status API to preflight. Route loopback
// audio through ScreenCaptureKit instead (Electron's documented opt-out) so the
// single Screen & System Audio Recording grant covers everything.
if (process.platform === 'darwin') app.commandLine.appendSwitch('disable-features', 'MacCatapLoopbackAudioForScreenShare')

let mainWin = null
let overlayWin = null
let tray = null
// Set true only when the user really wants to quit (tray → Quit); otherwise
// closing the window just hides it so Poyse keeps watching for meetings.
app.isQuitting = false

// --- Desktop OAuth return: poyse://auth?a=<access>&r=<refresh> deep link -------
app.setAsDefaultProtocolClient('poyse')
let pendingAuthTokens = null
function handleDeepLink(url) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'poyse:') return
    const access_token = u.searchParams.get('a')
    const refresh_token = u.searchParams.get('r')
    if (!access_token || !refresh_token) return
    const tokens = { access_token, refresh_token }
    if (mainWin && !mainWin.isDestroyed()) {
      showMainWindow()
      mainWin.webContents.send('poyse:auth-tokens', tokens)
    } else {
      pendingAuthTokens = tokens // window not ready yet → flush on load
    }
  } catch { /* ignore malformed link */ }
}
// Single-instance: the OS opening the poyse:// link launches a second instance
// (Windows/Linux) whose argv we route into the running app; macOS uses open-url.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    const link = argv.find((a) => typeof a === 'string' && a.startsWith('poyse://'))
    if (link) handleDeepLink(link)
    showMainWindow()
  })
}
app.on('open-url', (_e, url) => handleDeepLink(url))
// Windows cold start: if the poyse:// link launched THIS (first) instance, the
// link is in our own argv — `second-instance` only covers the warm-app case.
// handleDeepLink buffers into pendingAuthTokens until the window loads.
{
  const coldLink = process.argv.find((a) => typeof a === 'string' && a.startsWith('poyse://'))
  if (coldLink) handleDeepLink(coldLink)
}
// Cmd+Q / Dock-Quit must actually quit: win.on('close') hides to tray unless
// app.isQuitting, which only the tray's Quit set — mark it on ANY quit intent.
// Quitting mid-capture (tray Quit, Cmd+Q, Dock) must first STOP the capture in
// the renderer — that is what ends the meeting row and indexes its memory.
// Killing the renderer outright leaves the meeting "Live" forever.
let quitDraining = false
function quitApp() {
  app.isQuitting = true
  if (quitDraining) return
  if (!captureState.active || !mainWin || mainWin.isDestroyed()) { app.quit(); return }
  quitDraining = true
  mainWin.webContents.send('poyse:capture-stop')
  const hardStop = setTimeout(() => app.quit(), 6000)
  const onState = (_e, s) => {
    if (s && s.active) return
    ipcMain.removeListener('capture:state', onState)
    clearTimeout(hardStop)
    // Leave the teardown's deferred memory-index call (1.5s) time to fire.
    setTimeout(() => app.quit(), 2500)
  }
  ipcMain.on('capture:state', onState)
}
app.on('before-quit', (e) => {
  if (captureState.active && !quitDraining && mainWin && !mainWin.isDestroyed()) {
    e.preventDefault()
    quitApp()
    return
  }
  app.isQuitting = true
  stopMicMonitor()
})

// --- Granola-style meeting auto-detect ---------------------------------------
// Poll open window titles for an in-progress call (Zoom/Meet/Teams). When one
// starts, surface Poyse on the live-meeting page so the operator can start the
// copilot without hunting for the app. Uses desktopCapturer window names, which
// need the Screen Recording permission we already require for system audio.
let meetingActive = false
let meetingMisses = 0
let watchTimer = null

// Window titles arrive with the browser's own suffix when the call runs in a
// tab ("… | Microsoft Teams - Google Chrome") — strip it before matching.
const BROWSER_SUFFIX = /\s+[-–—]\s+(google chrome|chromium|microsoft edge|brave|arc|safari|firefox|opera|vivaldi|zen browser)$/i
// A Teams window is "<something> | Microsoft Teams" whether it is a call or the
// idle app; only the left-hand side tells them apart. These are the nav tabs of
// the idle app (in the UI languages Poyse ships) — anything else is a meeting
// subject, i.e. an actual call. Matching "microsoft teams.*meeting" instead —
// what we did before — never fired, because a real call reads
// "ISO 27001 - AMTI | Microsoft Teams", with no "meeting" anywhere in it.
const TEAMS_IDLE_TABS = new Set([
  'microsoft teams', 'chat', 'chats', 'calendar', 'teams', 'activity', 'calls', 'files', 'apps',
  'store', 'help', 'settings', 'search', 'more', 'whiteboard', 'planner', 'tasks', 'onenote', 'shifts',
  'chat e canali', 'calendario', 'chiamate', 'attività', 'file', 'app', 'impostazioni', 'cerca', 'altro',
  'conversations', 'calendrier', 'appels', 'activité', 'fichiers', 'paramètres', 'recherche', 'plus',
  'unterhaltung', 'kalender', 'anrufe', 'aktivität', 'dateien', 'einstellungen', 'suche', 'mehr',
  'llamadas', 'actividad', 'archivos', 'ajustes', 'buscar', 'más',
])

// Teams/Slack prefix the title with an unread badge ("(2) Chat | Microsoft
// Teams") — strip it or every DM would look like a meeting subject.
const BADGE_PREFIX = /^(\(\d+\)|[•●])\s*/
function cleanTitle(rawName) {
  return String(rawName || '').replace(BROWSER_SUFFIX, '').replace(BADGE_PREFIX, '').trim()
}

function isMeetingWindow(rawName) {
  const n = cleanTitle(rawName)
  if (!n) return false
  if (/poyse/i.test(n)) return false                          // our own windows
  if (/^zoom (meeting|webinar)/i.test(n)) return true         // in-call window; the idle app is just "Zoom"/"Zoom Workplace"
  // NOT a bare "Google Meet" match: that is the meet.google.com landing tab (and
  // any doc mentioning it). An actual call reads "Meet – abc-defg-hij".
  if (/(^|[\s(])meet\s*[–—-]\s/i.test(n)) return true         // "Meet – abc-defg-hij"
  if (/^microsoft teams meeting$/i.test(n)) return true
  const teams = n.match(/^(.*?)\s*[|｜]\s*microsoft teams$/i)
  if (teams) {
    const left = teams[1].trim().toLowerCase()
    // A chat/DM open in the idle app reads "Chat | Personal | <name> | Microsoft
    // Teams" — the whole left side isn't an idle-tab name, but its FIRST segment
    // ("Chat") is. Reject on either so a DM isn't mistaken for a call.
    const firstSeg = left.split(/\s*[|｜]\s*/)[0]
    return !TEAMS_IDLE_TABS.has(left) && !TEAMS_IDLE_TABS.has(firstSeg)
  }
  return false
}

// getSources enumerates every window via ScreenCaptureKit — not free. Guard
// against overlapping polls (a slow enumeration + a 12s timer must not stack
// up and stutter the app).
let detectInFlight = false
async function detectMeeting() {
  if (detectInFlight) return
  // Reading window titles needs Screen & System Audio Recording. Check the
  // status silently (getMediaAccessStatus never prompts) and stay quiet when
  // it is missing: NEVER pop the system dialog from a background poll — that
  // is exactly the "permission prompt the moment I open Poyse during a call"
  // complaint. The prompt belongs to the capture flow (perm:requestScreen),
  // where the meeting page explains it and restarts back into the call. Until
  // then the mic monitor and the calendar cover detection with no permission.
  if (screenStatus() !== 'granted') return
  detectInFlight = true
  let sources
  try {
    sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
  } catch {
    return // no Screen Recording permission yet, or transient failure
  } finally {
    detectInFlight = false
  }
  const hit = sources.find((s) => isMeetingWindow(s.name))
  if (hit) {
    meetingMisses = 0
    if (!meetingActive) {
      meetingActive = true
      if (!captureBusy()) onMeetingStarted(hit.name)
    }
  } else if (meetingActive) {
    // Zoom's window title stops matching when the call is minimized to its
    // floating panel — require consecutive misses before declaring the meeting
    // over, so minimize/restore can't retrigger onMeetingStarted mid-call.
    meetingMisses += 1
    if (meetingMisses >= 3) {
      meetingActive = false
      meetingMisses = 0
      // Call over and the prompt was never acted on — clean it up.
      if (detectWin && !detectWin.isDestroyed()) detectWin.close()
    }
  }
}

// Floating "Meeting detected" prompt — a small always-on-top window shown over
// WHATEVER app has focus (a macOS Notification is unreliable for ad-hoc-signed
// apps, and raising the main window can't steal focus from the meeting app).
let detectWin = null
// Which signal opened the current prompt ('window' | 'calendar' | 'mic' |
// 'manual') — the mic path closes its own prompt again when the mic goes quiet.
let detectVia = ''
let lastPromptAt = 0
// ctx (all optional): { title, join, meeting, event, soon, via } — the calendar
// sweep passes the event's subject + join link so the prompt can say WHICH call
// is starting and open it; window-title detection passes just the subject; the
// mic monitor passes via=mic (and a subject only if a call window also matched).
const DETECT_KEYS = ['title', 'join', 'meeting', 'event', 'soon', 'via']
function detectUrl(ctx) {
  const q = new URLSearchParams()
  for (const k of DETECT_KEYS) {
    if (ctx && ctx[k]) q.set(k, String(ctx[k]))
  }
  const s = q.toString()
  return `${APP_URL}/detected${s ? `?${s}` : ''}`
}
// Prompt windows follow the cursor's display, not the primary one — the call
// is usually on the screen the operator is looking at.
function promptArea() {
  try { return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea } catch { return screen.getPrimaryDisplay().workArea }
}
function openDetectPrompt(ctx) {
  lastPromptAt = Date.now()
  if (detectWin && !detectWin.isDestroyed()) {
    // Already up (e.g. the mic fired, now window detection knows the subject):
    // MERGE the contexts rather than stacking windows — and never lose what the
    // calendar knew (join link, synced meeting id) to a poorer later signal.
    const cur = (() => { try { return detectWin.webContents.getURL() } catch { return '' } })()
    let curQ
    try { curQ = new URL(cur).searchParams } catch { curQ = new URLSearchParams() }
    const merged = {}
    for (const k of DETECT_KEYS) merged[k] = (ctx && ctx[k]) || curQ.get(k) || ''
    const next = detectUrl(merged)
    if (next !== cur) detectWin.loadURL(next)
    detectWin.showInactive()
    return
  }
  detectVia = String((ctx && ctx.via) || 'window')
  const area = promptArea()
  const W = 372
  const H = 188
  detectWin = new BrowserWindow({
    width: W,
    height: H,
    x: area.x + area.width - W - 20,
    y: area.y + 20,
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: true,
    backgroundColor: '#14181d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  detectWin.setAlwaysOnTop(true, 'screen-saver')
  detectWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  detectWin.on('closed', () => { detectWin = null })
  detectWin.loadURL(detectUrl(ctx))
  // Visible but NOT focused — the operator is mid-call; don't yank their keyboard.
  detectWin.showInactive()
}

// "ISO 27001 - AMTI | Microsoft Teams" → "ISO 27001 - AMTI", so the meeting is
// born with the real subject. Generic in-call titles carry no subject.
function meetingTitleFrom(rawName) {
  const n = cleanTitle(rawName)
  const teams = n.match(/^(.*?)\s*[|｜]\s*microsoft teams$/i)
  if (teams) return teams[1].trim()
  const meet = n.match(/^meet\s*[–—-]\s*(.+)$/i)
  if (meet && !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(meet[1].trim())) return meet[1].trim()
  return ''
}

// --- Capture state (mirrored from the renderer) ------------------------------
// The live meeting page reports whether incognito capture is running so the
// tray can show it (● Listening — <title> / Stop) — essential in discreet mode,
// where the main window stays hidden — and so the detectors don't prompt for
// the mic WE are using.
// active = device capture running in the main window (tray Stop applies);
// busy = any live call surface, incl. a bot call in the embedded webview (its
// mic use must not trigger a "Call detected" prompt either).
let captureState = { active: false, busy: false, meetingId: '', title: '' }
let captureStartedAt = 0
function captureBusy() {
  return captureState.active || captureState.busy || Date.now() - captureStartedAt < 30_000
}
// The renderer clears its state on SPA navigation, but not on a hard reload,
// a crash, or a loadURL from main — main is authoritative for those, or the
// tray would read "● Listening" forever and every detector would stay muted.
function clearCaptureState() {
  if (!captureState.active && !captureState.busy) return
  captureState = { active: false, busy: false, meetingId: '', title: '' }
  refreshTrayMenu()
  if (overlayDiscreet && overlayWin && !overlayWin.isDestroyed()) overlayWin.close()
}

// --- Granola-style mic-in-use detection (macOS) ------------------------------
// The most reliable "a call just started" signal there is: a meeting app opens
// the microphone. Fires for Zoom/Teams/Meet/FaceTime/Slack/WhatsApp/Discord/
// Webex alike, needs NO permission (unlike window titles, which die silently
// without Screen Recording). A tiny CoreAudio helper (electron/helpers/
// micmon.swift → electron/bin/micmon, shipped via extraResources) prints
// "on"/"off" on every change; we debounce a few seconds so Siri/dictation
// blips don't prompt.
let micProc = null
let micOn = false
let micPromptTimer = null
function micmonPath() {
  const candidates = [
    path.join(process.resourcesPath || '', 'bin', 'micmon'), // packaged
    path.join(__dirname, 'bin', 'micmon'),                    // pnpm desktop
  ]
  return candidates.find((p) => { try { return fs.existsSync(p) } catch { return false } }) || null
}
function startMicMonitor() {
  if (process.platform !== 'darwin' || micProc) return
  const bin = micmonPath()
  if (!bin) return
  let proc
  try { proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] }) } catch { return }
  micProc = proc
  let buf = ''
  proc.stdout.on('data', (d) => {
    buf += String(d)
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      onMicLine(line)
    }
  })
  proc.on('error', () => { /* handled by exit */ })
  proc.on('exit', () => {
    if (micProc === proc) micProc = null
    micOn = false
    // Crashed? Come back after a pause — but never fight a real quit.
    if (!app.isQuitting) setTimeout(startMicMonitor, 30_000)
  })
  refreshTrayMenu()
}
function stopMicMonitor() {
  const p = micProc
  micProc = null
  if (p) { try { p.stdin.end() } catch { /* ignore */ } try { p.kill() } catch { /* ignore */ } }
}
function onMicLine(line) {
  if (line === 'on') {
    micOn = true
    clearTimeout(micPromptTimer)
    micPromptTimer = setTimeout(() => { if (micOn) void onMicInUse() }, 4000)
  } else if (line === 'off') {
    micOn = false
    clearTimeout(micPromptTimer)
    // The prompt the mic opened was never acted on and the call is over → tidy up.
    if (detectVia === 'mic' && detectWin && !detectWin.isDestroyed()) detectWin.close()
  } else if (line.startsWith('rect')) {
    // The helper reports the call window's bounds (global points) so we can dock
    // the coaching HUD beside it. "rect none" = no call window on screen.
    const parts = line.split(/\s+/)
    if (parts[1] === 'none') callRect = null
    else {
      const [x, y, w, h] = parts.slice(1, 5).map(Number)
      callRect = [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? { x, y, w, h } : null
    }
    positionOverlayNearCall()
    return // not a tray-relevant change
  }
  refreshTrayMenu()
}
// Bounds of the detected call window (Zoom/Teams/Meet), from the helper.
let callRect = null
// Pin the overlay panel top-center (26px down) on the display the call is on
// (else the cursor's display). The operator can drag it; we only re-place it
// when the call moves to ANOTHER display.
let overlayDisplayId = null
const OVERLAY_TOP = 26
function positionOverlayNearCall(force) {
  if (!overlayWin || overlayWin.isDestroyed()) return
  const [ow] = overlayWin.getSize()
  let disp
  try {
    disp = callRect
      ? screen.getDisplayMatching({ x: callRect.x, y: callRect.y, width: callRect.w, height: callRect.h })
      : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  } catch { disp = screen.getPrimaryDisplay() }
  if (!force && overlayDisplayId === disp.id) return
  overlayDisplayId = disp.id
  const wa = disp.workArea
  const x = Math.round(wa.x + (wa.width - ow) / 2)
  const y = Math.round(wa.y + OVERLAY_TOP)
  try { overlayWin.setPosition(x, y, false) } catch { /* display changed */ }
}
async function onMicInUse() {
  if (captureBusy()) return                     // that's our own capture
  if (Date.now() - lastPromptAt < 90_000) return // already prompted for this call
  // Best-effort subject: if a known call window is up (needs Screen Recording),
  // name the meeting after it — otherwise it is just "Call detected".
  let title = ''
  try {
    if (screenStatus() === 'granted') {
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
      const hit = sources.find((s) => isMeetingWindow(s.name))
      if (hit) title = meetingTitleFrom(hit.name)
    }
  } catch { /* no permission — fine */ }
  if (!micOn || captureBusy()) return
  openDetectPrompt({ title, via: 'mic' })
}

// --- Floating notice (e.g. "Your notes are ready") ---------------------------
// Same idea as the detect prompt — a small always-on-top window that shows over
// whatever has focus, with no need for the main app to be visible — but
// bottom-right, and it dismisses itself.
let noticeWin = null
let noticeTimer = null
function openNotice(ctx) {
  const q = new URLSearchParams()
  for (const k of ['title', 'body', 'path']) if (ctx && ctx[k]) q.set(k, String(ctx[k]))
  const url = `${APP_URL}/notice?${q.toString()}`
  const W = 372
  const H = 132
  if (noticeWin && !noticeWin.isDestroyed()) {
    noticeWin.loadURL(url)
    noticeWin.showInactive()
  } else {
    const area = promptArea()
    noticeWin = new BrowserWindow({
      width: W,
      height: H,
      x: area.x + area.width - W - 24,
      y: area.y + area.height - H - 24,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      fullscreenable: false,
      skipTaskbar: true,
      backgroundColor: '#14181d',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    noticeWin.setAlwaysOnTop(true, 'screen-saver')
    noticeWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    noticeWin.on('closed', () => { noticeWin = null })
    noticeWin.loadURL(url)
    noticeWin.showInactive()
  }
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { if (noticeWin && !noticeWin.isDestroyed()) noticeWin.close() }, 20_000)
}

// --- macOS permissions -------------------------------------------------------
// Screen & System Audio Recording is the one grant that unlocks BOTH loopback
// audio and window titles (see the CATap opt-out at the top). macOS applies a
// fresh grant only at the NEXT launch of the app, so remember what we had at
// startup: "granted now, but not at launch" means "restart to apply".
//
// Why it keeps asking: the bundle is ad-hoc signed (electron-builder.yml
// mac.identity '-'), so TCC pins the grant to the build's cdhash — every
// rebuild is a new app to macOS and the grant has to be given ONCE more. Only a
// Developer ID signature (a stable designated requirement) makes it survive
// rebuilds. Within one installed build it is remembered.
let screenStatusAtLaunch = 'granted'
function screenStatus() {
  if (process.platform !== 'darwin') return 'granted'
  try { return systemPreferences.getMediaAccessStatus('screen') } catch { return 'unknown' }
}
function screenPermissionInfo() {
  const status = screenStatus()
  return { status, needsRelaunch: status === 'granted' && screenStatusAtLaunch !== 'granted' }
}
// Where to land after a restart — ours (app:relaunch) or the "Quit & Reopen"
// macOS offers when the grant is toggled in System Settings — so a permission
// round-trip mid-call comes back INTO the call instead of the sign-in page.
// Kept for a few minutes only; anything older is a stale note.
function resumeFile() { return path.join(app.getPath('userData'), 'resume.json') }
function setResumePath(p) {
  const s = String(p || '')
  try {
    if (!s.startsWith('/') || s.startsWith('//')) { fs.rmSync(resumeFile(), { force: true }); return }
    fs.writeFileSync(resumeFile(), JSON.stringify({ path: s, at: Date.now() }))
  } catch { /* best effort */ }
}
function takeResumePath() {
  try {
    const f = resumeFile()
    if (!fs.existsSync(f)) return ''
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    fs.rmSync(f, { force: true })
    const fresh = j && typeof j.path === 'string' && Date.now() - Number(j.at || 0) < 10 * 60_000
    return fresh && j.path.startsWith('/') && !j.path.startsWith('//') ? j.path : ''
  } catch { return '' }
}

function onMeetingStarted(windowName) {
  // The floating prompt is the one surface (a native Notification is unreliable
  // for ad-hoc-signed apps, and showing both means two prompts for one call).
  openDetectPrompt({ title: meetingTitleFrom(windowName) })
}

function startMeetingWatch() {
  if (watchTimer) return
  void detectMeeting()
  // 12s balances popup latency (~6s average to detect a starting call) against
  // the per-poll cost of window enumeration, which can hitch the UI.
  watchTimer = setInterval(() => void detectMeeting(), 12000)
}

// --- Tray / menubar + start-at-login -----------------------------------------
// The ONE way back into the app — the tray icon, every tray menu entry, the
// Dock icon, a second launch, a deep link. On macOS showing a window is not
// enough to make it appear:
//   - Cmd+H / "Hide Poyse AI" hides the whole NSApplication. win.show() on a
//     hidden app changes nothing visible; only app.show() unhides it.
//   - A click on the tray or Dock doesn't make us the active app, so a shown
//     window can end up behind whatever was in front. app.focus({steal}) is
//     what actually raises it.
// Missing both is why "hide" used to be a one-way door — even relaunching the
// app hit the single-instance lock and called show() on a still-hidden app.
function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) createWindow()
  if (process.platform === 'darwin') { try { app.show() } catch { /* best effort */ } }
  if (mainWin.isMinimized()) mainWin.restore()
  mainWin.show()
  mainWin.focus()
  try { app.focus({ steal: true }) } catch { /* best effort */ }
}
// getLoginItemSettings() is synchronous and slow on macOS 13+ (SMAppService);
// the tray menu is rebuilt on every mic/capture tick, so cache the answer.
let openAtLoginCached = null
function isOpenAtLogin() {
  if (openAtLoginCached === null) {
    try { openAtLoginCached = !!app.getLoginItemSettings().openAtLogin } catch { openAtLoginCached = false }
  }
  return openAtLoginCached
}
function setOpenAtLogin(v) {
  try { app.setLoginItemSettings({ openAtLogin: v, openAsHidden: true }) } catch { /* ignore */ }
  openAtLoginCached = !!v
  refreshTrayMenu(true)
}
// Detection is best-effort (window titles differ per app version and UI
// language). When it misses, this dumps what Poyse can actually see so the
// patterns can be fixed from real data instead of guesswork.
async function copyWindowTitles() {
  let names = []
  try {
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
    names = sources.map((s) => `${isMeetingWindow(s.name) ? '[meeting] ' : ''}${s.name}`)
  } catch { names = ['(could not enumerate windows — Screen Recording permission?)'] }
  clipboard.writeText(names.join('\n'))
  try { new Notification({ title: 'Poyse AI', body: `${names.length} window titles copied to the clipboard.` }).show() } catch { /* optional */ }
}

let trayMenuSig = ''
function refreshTrayMenu(force) {
  if (!tray) return
  // Only rebuild when something the menu shows actually changed.
  const sig = JSON.stringify([captureState, micOn, !!micProc, isOpenAtLogin(), trayUpcoming])
  if (!force && sig === trayMenuSig) return
  trayMenuSig = sig
  // macOS: a dot next to the menubar icon while listening — the only always-
  // visible sign of a discreet capture.
  if (process.platform === 'darwin') { try { tray.setTitle(captureState.active ? ' ●' : '') } catch { /* ignore */ } }
  const listening = captureState.active
    ? [
        { label: `● Listening${captureState.title ? ` — ${captureState.title.slice(0, 40)}` : ''}`, enabled: false },
        { label: 'Show live meeting', click: showMainWindow },
        { label: 'Open floating overlay', click: () => openOverlay(captureState.meetingId, { discreet: true }) },
        { label: 'Stop listening', click: () => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('poyse:capture-stop') } },
        { type: 'separator' },
      ]
    : []
  const upcoming = trayUpcoming.length
    ? [
        { label: 'Upcoming today', enabled: false },
        ...trayUpcoming.map((m) => ({
          label: `${m.when ? m.when + '  ' : ''}${m.title}`,
          click: () => { if (/^https?:/i.test(m.join)) void shell.openExternal(m.join); else showMainWindow() },
        })),
        { type: 'separator' },
      ]
    : []
  tray.setContextMenu(Menu.buildFromTemplate([
    ...listening,
    ...upcoming,
    { label: 'Open Poyse AI', click: showMainWindow },
    // Escape hatch for when auto-detect misses the call (unknown window title,
    // no calendar connected): pop the same prompt on demand.
    { label: 'Start Poyse on this call…', click: () => openDetectPrompt({ via: 'manual' }) },
    { type: 'checkbox', label: 'Start at login', checked: isOpenAtLogin(), click: (item) => setOpenAtLogin(item.checked) },
    { type: 'separator' },
    { label: 'Copy open window titles (debug)', click: () => void copyWindowTitles() },
    ...(process.platform === 'darwin'
      ? [{ label: `Mic monitor: ${micProc ? (micOn ? 'mic in use' : 'idle') : 'not running'}`, enabled: false }]
      : []),
    { label: 'Quit Poyse AI', click: quitApp },
  ]))
}
function createTray() {
  if (tray) return
  let img = nativeImage.createFromPath(path.join(__dirname, 'tray.png'))
  if (process.platform === 'darwin' && !img.isEmpty()) img = img.resize({ width: 18, height: 18 })
  tray = new Tray(img)
  tray.setToolTip('Poyse AI')
  tray.on('click', showMainWindow)
  refreshTrayMenu()
}

// Persistent partition for the embedded meeting <webview> (Meet/Zoom/Teams).
// Isolated from the Poyse app session so cookies/logins don't mix, but persistent
// so a Google/Zoom login inside it survives across launches.
const MEETING_PARTITION = 'persist:poyse-meeting'

// Which deployment to load. Defaults to the production app so the desktop shell
// "just works"; point at the Vite dev server for local development.
const APP_URL = process.env.POYSE_URL || 'https://poyse.ai'
const APP_ORIGIN = (() => { try { return new URL(APP_URL).origin } catch { return APP_URL } })()
// IPC handlers only serve our own pages: the preload bridge is injected into
// whatever a window navigates to, so an in-window third-party page must not
// be able to drive captures, notices or the main window.
// Overlay hotkeys. The panel never takes focus from the call (showInactive), so
// keys pressed "in the overlay" would never arrive mid-conversation. While the
// panel is up these chords are global; they are released the moment it closes.
// Modifiers chosen to stay out of the way of the call app and the browser:
// ⌃⌥ on macOS, Alt+Shift elsewhere (Ctrl+Alt is AltGr on many EU layouts).
const OVERLAY_KEYS = { K: 'ask', P: 'pin', E: 'why', X: 'dismiss', T: 'translate', H: 'hide', Left: 'prev', Right: 'next' }
const OVERLAY_MOD = process.platform === 'darwin' ? 'Control+Alt+' : 'Alt+Shift+'
let overlayKeysOn = false

function registerOverlayKeys() {
  if (overlayKeysOn) return
  overlayKeysOn = true
  for (const [key, action] of Object.entries(OVERLAY_KEYS)) {
    try {
      globalShortcut.register(OVERLAY_MOD + key, () => {
        if (!overlayWin || overlayWin.isDestroyed()) return
        // Asking means typing: that one action does bring the panel forward.
        if (action === 'ask') { try { overlayWin.show(); overlayWin.focus() } catch { /* ignore */ } }
        overlayWin.webContents.send('poyse:overlay-key', action)
      })
    } catch { /* chord taken by another app — the in-panel keys still work */ }
  }
}

function unregisterOverlayKeys() {
  if (!overlayKeysOn) return
  overlayKeysOn = false
  for (const key of Object.keys(OVERLAY_KEYS)) {
    try { globalShortcut.unregister(OVERLAY_MOD + key) } catch { /* ignore */ }
  }
}
app.on('will-quit', () => { try { globalShortcut.unregisterAll() } catch { /* ignore */ } })

function fromApp(e) {
  try { return new URL(e.senderFrame.url).origin === APP_ORIGIN } catch { return false }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'Poyse AI',
    backgroundColor: '#14181d',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The window lives hidden in the tray most of the time, and Chromium
      // throttles timers in hidden windows — which would stall the calendar
      // sweep that fires the pre-meeting prompt. Keep it running at full rate.
      backgroundThrottling: false,
      // Allow <webview> so the live meeting (Meet/Zoom/Teams) can be embedded
      // in-app — an iframe can't (providers send X-Frame-Options), a webview can.
      webviewTag: true,
    },
  })

  // Grant the embedded meeting webview camera/mic so the call actually works.
  const meetingSession = session.fromPartition(MEETING_PARTITION)
  meetingSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'))
  meetingSession.setPermissionCheckHandler((_wc, permission) => permission === 'media')

  // Fulfil getDisplayMedia() with LOOPBACK audio (+ a screen source, required by
  // the API but never used — SystemAudioSource drops the video track).
  session.defaultSession.setDisplayMediaRequestHandler(
    (_request, callback) => {
      desktopCapturer
        .getSources({ types: ['screen'] })
        // No screen source (Screen Recording permission missing, or granted
        // after launch — macOS applies it at the next launch): deny cleanly.
        // callback({ video: undefined }) would throw in main and surface as a
        // cryptic "Invalid capture constraints" in the renderer.
        .then((sources) => (sources.length > 0 ? callback({ video: sources[0], audio: 'loopback' }) : callback({})))
        .catch(() => callback({}))
    },
    { useSystemPicker: false },
  )

  // Auto-approve media permission prompts for our own app (mic + display),
  // plus notifications so the renderer's pre-call brief alerts can toast.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === 'media' || permission === 'display-capture' || permission === 'notifications')
  })

  mainWin = win
  // Closing the window hides it (keep running in the tray + meeting watcher);
  // only a real Quit (tray → Quit) actually closes it.
  win.on('close', (e) => {
    if (!app.isQuitting) { e.preventDefault(); win.hide() }
  })
  win.on('closed', () => { if (mainWin === win) mainWin = null })
  // Keep the main window on our origin: external links open in the browser.
  win.webContents.on('will-navigate', (e, url) => {
    let origin = ''
    try { origin = new URL(url).origin } catch { /* opaque */ }
    if (origin !== APP_ORIGIN) {
      e.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    }
  })
  // A full (non-SPA) navigation or a crash destroys any running capture.
  win.webContents.on('did-start-navigation', (e, _url, isInPlace, isMainFrameArg) => {
    const mainFrame = typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMainFrameArg
    const sameDoc = typeof e.isSameDocument === 'boolean' ? e.isSameDocument : isInPlace
    if (mainFrame && !sameDoc) clearCaptureState()
  })
  win.webContents.on('render-process-gone', () => clearCaptureState())
  // If an OAuth deep link arrived before the window was ready, deliver it now.
  win.webContents.on('did-finish-load', () => {
    if (pendingAuthTokens) { win.webContents.send('poyse:auth-tokens', pendingAuthTokens); pendingAuthTokens = null }
  })
  win.loadURL(`${APP_URL}/signin`)
}

// Granola-style in-call overlay: a small, frameless, always-on-top companion
// window showing ONLY the current suggestion, so it floats over the meeting.
// Opened in "discreet" mode (from the detect prompt, main window hidden) the
// overlay is the ONLY visible surface of the call, and closes itself when the
// capture ends — the "notes ready" notice takes over from there.
let overlayDiscreet = false
function openOverlay(meetingId, opts) {
  overlayDiscreet = !!(opts && opts.discreet)
  if (overlayWin && !overlayWin.isDestroyed()) {
    // Retarget if a different meeting asks for focus mode — otherwise a stale
    // overlay keeps streaming the previous meeting's suggestions.
    const cur = (() => { try { return overlayWin.webContents.getURL() } catch { return '' } })()
    if (!cur.endsWith(`/overlay/${meetingId}`)) overlayWin.loadURL(`${APP_URL}/overlay/${meetingId}`)
    // Visibility is driven by the renderer (shown while a caption is up).
    return
  }
  const W = 812
  const H = 120
  const area = promptArea()
  // The Poyse panel (design: 812px wide, top-center, frosted). macOS vibrancy
  // supplies the real blur of the call behind it — NOT transparent:true, which
  // the window server can cull over a full-screen call. The renderer paints the
  // panel gradient over the material and reports its content height
  // ('overlay:resize') so the window always hugs the card stack.
  overlayWin = new BrowserWindow({
    show: false,
    width: W,
    height: H,
    x: Math.round(area.x + (area.width - W) / 2),
    y: Math.round(area.y + OVERLAY_TOP),
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    vibrancy: 'hud',
    visualEffectState: 'active',
    roundedCorners: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  // "Hidden from screen share": excluded from screen capture / recordings, so
  // the counterpart never sees the coaching even if the operator shares a screen.
  try { overlayWin.setContentProtection(true) } catch { /* unsupported */ }
  // Float above other apps, including a full-screen meeting window.
  overlayWin.setAlwaysOnTop(true, 'screen-saver')
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  overlayWin.on('closed', () => { overlayWin = null; overlayDisplayId = null; unregisterOverlayKeys() })
  registerOverlayKeys()
  overlayWin.loadURL(`${APP_URL}/overlay/${meetingId}`)
  // Center on the call's display as soon as it's up (re-centers only if the
  // call later moves to another display).
  overlayDisplayId = null
  overlayWin.webContents.once('did-finish-load', () => {
    positionOverlayNearCall(true)
    // Never steal focus from the call — the operator clicks in when they want keys.
    overlayWin.showInactive()
  })
}

// The renderer measured its panel: match the window height, keep it top-centered
// (width fixed by the design; height hugs the card stack, min/max sane).
ipcMain.on('overlay:resize', (e, height, width) => {
  if (!fromApp(e) || !overlayWin || overlayWin.isDestroyed()) return
  const h = Math.max(40, Math.min(900, Math.round(Number(height) || 0)))
  const [curW, curH] = overlayWin.getSize()
  const w = Math.max(200, Math.min(1000, Math.round(Number(width) || curW)))
  if (Math.abs(curH - h) < 2 && Math.abs(curW - w) < 2) return
  const [x, y] = overlayWin.getPosition()
  // Keep the panel's horizontal centre where it is (so the collapsed pill sits
  // centred under the same point as the full panel).
  const cx = x + curW / 2
  try { overlayWin.setBounds({ x: Math.round(cx - w / 2), y, width: w, height: h }, false) } catch { /* ignore */ }
})

ipcMain.handle('shell:openExternal', (e, url) => {
  if (!fromApp(e)) return
  const u = String(url)
  if (/^https?:\/\//i.test(u)) return shell.openExternal(u)
})
ipcMain.handle('overlay:open', (e, meetingId) => { if (fromApp(e)) openOverlay(String(meetingId)) })
// From the renderer's calendar sweep (see lib/useMeetingPrompt): a scheduled
// call is about to start — float the prompt over whatever app has focus.
ipcMain.handle('detect:show', (e, ctx) => { if (fromApp(e)) openDetectPrompt(ctx && typeof ctx === 'object' ? ctx : {}) })
// From the detect prompt: the main window takes over the meeting with
// quick-start. opts.discreet (the Granola way): the capture runs in the main
// window while it stays HIDDEN, and only the compact floating overlay shows —
// nothing big pops over the call. The tray shows "● Listening" meanwhile.
function openMeetingInMain(id, discreet) {
  if (!mainWin || mainWin.isDestroyed()) createWindow()
  if (detectWin && !detectWin.isDestroyed()) detectWin.close()
  // A different capture is still running in the main window — navigating
  // would kill it. Surface the running one instead of silently replacing it.
  if (captureState.active && captureState.meetingId && captureState.meetingId !== id) {
    showMainWindow()
    return
  }
  captureStartedAt = Date.now()
  mainWin.loadURL(`${APP_URL}/meeting/${encodeURIComponent(id)}?quickstart=1${discreet ? '&discreet=1' : ''}`)
  if (discreet) {
    openOverlay(id, { discreet: true })
    // Watchdog: if nothing is capturing 25s later (auto-start never reached —
    // session expired, meeting missing, bot-mode row…), show the window so the
    // operator isn't left with a hidden app and an empty overlay.
    const stamp = captureStartedAt
    setTimeout(() => { if (captureStartedAt === stamp && !captureState.active) showMainWindow() }, 25_000)
    return
  }
  showMainWindow()
}
ipcMain.handle('app:openMeeting', (e, meetingId, opts) => {
  if (!fromApp(e)) return
  openMeetingInMain(String(meetingId), !!(opts && typeof opts === 'object' && opts.discreet))
})
// Permission status/prompt for the meeting page's capture gate (see
// Meeting.tsx → startChecked). The prompt only ever shows once per installed
// build; afterwards macOS returns the stored answer without a dialog.
ipcMain.handle('perm:screen', (e) => (fromApp(e) ? screenPermissionInfo() : null))
ipcMain.handle('perm:requestScreen', async (e, resumePath) => {
  if (!fromApp(e)) return null
  setResumePath(resumePath)
  if (screenStatus() !== 'granted') {
    // Triggers the macOS prompt the first time; on later calls TCC answers from
    // its stored decision without a dialog. Either way this is what puts Poyse
    // in the Screen & System Audio Recording list, so the "turn it on in
    // System Settings" instruction becomes possible to follow.
    try { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }) } catch { /* declined */ }
  }
  return screenPermissionInfo()
})
// Last-resort unstick for the ad-hoc-signing trap (see screenPermissionInfo):
// after a rebuild TCC still lists Poyse — toggled ON — but the grant is pinned
// to the OLD binary's cdhash, so capture stays denied AND macOS refuses to
// prompt again because an entry already exists. Dropping the entry restores the
// first-run behaviour; the decision is cached per-process, so relaunch after.
ipcMain.handle('perm:resetScreen', async (e, resumePath) => {
  if (!fromApp(e) || process.platform !== 'darwin') return false
  const ok = await new Promise((resolve) => {
    try {
      const child = spawn('/usr/bin/tccutil', ['reset', 'ScreenCapture', BUNDLE_ID], { stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
    } catch { resolve(false) }
  })
  if (!ok) return false
  setResumePath(resumePath)
  app.isQuitting = true
  stopMicMonitor()
  app.relaunch()
  app.exit(0)
  return true
})
ipcMain.handle('perm:mic', async (e) => {
  if (!fromApp(e)) return null
  if (process.platform !== 'darwin') return 'granted'
  try {
    const ok = await systemPreferences.askForMediaAccess('microphone')
    return ok ? 'granted' : systemPreferences.getMediaAccessStatus('microphone')
  } catch { return 'unknown' }
})
ipcMain.handle('perm:openSettings', (e, which) => {
  if (!fromApp(e) || process.platform !== 'darwin') return
  const pane = which === 'microphone' ? 'Privacy_Microphone' : 'Privacy_ScreenCapture'
  return shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`)
})
// The live meeting page mirrors its capture state here (see Meeting.tsx).
ipcMain.on('capture:state', (e, s) => {
  if (!fromApp(e)) return
  const next = {
    active: !!(s && s.active),
    busy: !!(s && (s.busy || s.active)),
    meetingId: String((s && s.meetingId) || ''),
    title: String((s && s.title) || ''),
  }
  const ended = captureState.active && !next.active
  captureState = next
  refreshTrayMenu()
  // The overlay is an in-call surface: take it down as soon as the capture
  // ends (any mode) — otherwise "End call" looks like it did nothing while the
  // clock keeps counting.
  if (ended && overlayWin && !overlayWin.isDestroyed()) overlayWin.close()
})
// Stop from the overlay / tray → the main window's meeting page stops capture.
ipcMain.on('capture:stop', (e) => {
  if (!fromApp(e)) return
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('poyse:capture-stop')
})
// Today's upcoming meetings, pushed by the renderer's calendar sweep, for the
// menubar glance — one-click Join without opening the app.
let trayUpcoming = []
ipcMain.on('tray:upcoming', (e, list) => {
  if (!fromApp(e)) return
  const next = (Array.isArray(list) ? list : [])
    .filter((m) => m && typeof m === 'object')
    .slice(0, 5)
    .map((m) => ({ title: String(m.title || 'Meeting').slice(0, 48), join: String(m.join || ''), when: String(m.when || '') }))
  if (JSON.stringify(next) === JSON.stringify(trayUpcoming)) return
  trayUpcoming = next
  refreshTrayMenu(true)
})
// Post-call "notes ready" (and any other) floating notice from the renderer.
ipcMain.handle('notice:show', (e, ctx) => { if (fromApp(e)) openNotice(ctx && typeof ctx === 'object' ? ctx : {}) })
// From a notice: open the main window on an in-app path (/meetings/<id>).
// Full restart so a just-granted macOS permission takes effect. resumePath (an
// in-app path, e.g. the live meeting) is where the new instance lands.
ipcMain.handle('app:relaunch', (e, resumePath) => {
  if (!fromApp(e)) return
  setResumePath(resumePath)
  app.isQuitting = true
  stopMicMonitor()
  app.relaunch()
  app.exit(0)
})
ipcMain.handle('app:openPath', (e, p) => {
  if (!fromApp(e)) return
  const s = String(p || '')
  if (!s.startsWith('/') || s.startsWith('//')) return
  if (noticeWin && !noticeWin.isDestroyed()) noticeWin.close()
  if (!mainWin || mainWin.isDestroyed()) createWindow()
  // Never navigate away from a running capture — it lives in this window.
  if (!captureState.active) mainWin.loadURL(`${APP_URL}${s}`)
  showMainWindow()
})
ipcMain.on('overlay:close', (e) => { if (fromApp(e) && overlayWin && !overlayWin.isDestroyed()) overlayWin.close() })
ipcMain.on('app:expand', (e) => {
  if (!fromApp(e)) return
  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.close()
  showMainWindow()
})

// Popups from the embedded meeting (SSO, "open in app" prompts) AND any
// window.open/target=_blank from the app's own windows → open in the user's
// real browser rather than a bare, chromeless Electron window.
app.on('web-contents-created', (_e, contents) => {
  const type = contents.getType()
  if (type === 'webview' || type === 'window') {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
  }
})

app.whenReady().then(() => {
  const launchedAtLogin = (() => { try { return app.getLoginItemSettings().wasOpenedAtLogin } catch { return false } })()
  screenStatusAtLaunch = screenStatus()
  createTray()
  // Start-at-login ON by default (Granola-style always-on background watcher).
  // First run only; the user can turn it off from the tray. `hasEnabledLogin`
  // guards so we don't re-enable it after they've explicitly disabled it.
  try {
    if (!isOpenAtLogin() && !app.getLoginItemSettings().wasOpenedAtLogin) {
      const flag = require('node:path').join(app.getPath('userData'), '.login-init')
      const fs = require('node:fs')
      if (!fs.existsSync(flag)) { setOpenAtLogin(true); fs.writeFileSync(flag, '1') }
    }
  } catch { /* ignore */ }
  createWindow()
  // Back from a permission restart: land in the call we left, not on sign-in.
  // A discreet meeting path re-enters discreet mode (hidden window + overlay).
  const resume = takeResumePath()
  const resumeMeeting = resume.match(/^\/meeting\/([^/?#]+)\?(?:.*&)?quickstart=1(?:&.*)?$/)
  if (resumeMeeting) {
    openMeetingInMain(decodeURIComponent(resumeMeeting[1]), /(?:\?|&)discreet=1(?:&|$)/.test(resume))
  } else if (resume) {
    mainWin.loadURL(`${APP_URL}${resume}`)
    showMainWindow()
  } else if (launchedAtLogin && mainWin) {
    // If macOS auto-started us at login, stay in the background (tray only).
    mainWin.hide()
  }
  startMeetingWatch()
  startMicMonitor()
  app.on('activate', () => { showMainWindow() })
})

// Keep running in the tray when the window is closed/hidden. Real exit is via
// the tray's Quit (which sets app.isQuitting and calls app.quit()).
app.on('window-all-closed', () => {
  // no-op: the tray keeps Poyse alive to watch for meetings
})
