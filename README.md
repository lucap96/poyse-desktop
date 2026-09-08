# Poyse AI — Desktop app

Downloads for the Poyse AI desktop app. Grab the latest build from the
[**Releases**](https://github.com/lucap96/poyse-desktop/releases/latest) page:

- **macOS** (Apple Silicon): `Poyse-AI-mac-arm64.dmg` — open, drag to Applications. Unsigned beta: first launch → right-click the app → **Open**. The first call asks once for **Screen & System Audio Recording** (that is what lets Poyse hear the other side, no bot) and once for the **Microphone**; the app restarts back into the call. Each new release asks once more — a consequence of the unsigned beta.
- **Windows** (x64): `Poyse-AI-win-x64.zip` — unzip, run `Poyse AI.exe`. Unsigned beta: SmartScreen → **More info → Run anyway**.

The app is a thin Electron shell around the Poyse web app; it adds bot-free
system-audio capture, the meeting embedded in-app, and a floating focus-mode
overlay. Product source lives in a separate private repository.

## Releasing

Builds are produced by GitHub Actions (.github/workflows/release.yml) on
GitHub's own runners — Actions -> release -> Run workflow, or push a v* tag.
No local upload of the binaries required.
