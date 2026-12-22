# MeetCapture

> **A privacy-focused Chrome screen recorder with microphone and system audio capture, floating recording controls, and Windows-native capture exclusion.**

---

## 1. Overview

**MeetCapture** is a free, open-source Chrome Extension (Manifest V3) built for recording **Google Meet calls**, **Chrome browser tabs**, **application windows**, and **entire computer monitors** — with zero paid APIs, zero external servers, and 100% local IndexedDB storage.

When paired with the optional **Windows Native Floating Controls Companion** (`com.meetcapture.controls`), the Always-on-Top floating recording controls remain visible on your Windows desktop while being **excluded from your exported Entire Screen WebM recordings** using Windows `SetWindowDisplayAffinity(..., WDA_EXCLUDEFROMCAPTURE)`.

---

## 2. Features

- **Three Independent Capture Modes**
  - **Chrome Tab**: Uses `chrome.tabCapture` + Offscreen Document recording for seamless single-tab capture (with native `desktopCapture` tab-picker fallback when `activeTab` is unavailable on background tabs). Recording continues even when switching tabs.
  - **Entire Screen**: Opens a larger, centered **Select Your Entire Screen** preparation window before Chrome's native monitor picker to capture your full monitor, desktop, PowerPoint, PDFs, and app switching.
  - **Application Window**: Uses Chrome's native window picker to capture a single application window.
- **Audio Mixing Architecture**
  - Independent **Microphone** and **Tab / System Audio** toggles.
  - Web Audio API (`AudioContext`, `MediaStreamAudioSourceNode`, `MediaStreamAudioDestinationNode`) mixes microphone and system/tab audio into a single synchronized stream without echo or duplicate tracks.
  - Automatically prevents self-echo by never routing microphone or desktop-capture system audio back to speakers.
  - Surfaces clear notices when microphone permission is denied or OS system audio is unavailable.
- **Google Meet Integration & Live Camera Bubble**
  - Optional detection of active `meet.google.com` tabs with explicit user consent prompt (never auto-records or bypasses Meet controls).
  - Draggable circular webcam self-view overlay rendered inside a Shadow DOM at the bottom-left of Google Meet tabs (appears in Meet Tab & Screen recordings; releases camera tracks immediately when hidden or disabled).
- **Always-on-Top Floating Controls + Capture Exclusion**
  - **Optional Windows Native Companion**: Borderless, draggable `WS_EX_TOPMOST` window hidden from Entire Screen capture via `WDA_EXCLUDEFROMCAPTURE`.
  - **Document Picture-in-Picture Fallback**: Automatically falls back to Chrome's Always-on-Top Document Picture-in-Picture (`WS_EX_TOPMOST`) or compact floating controls window when the companion is not installed or on non-Windows platforms.
- **Local Chunked Storage & Library**
  - Streams `MediaRecorder` WebM (`VP9+Opus` / `VP8+Opus`) chunks every second into local **IndexedDB** (`MeetCaptureDB`).
  - Built-in Studio Dashboard, Recordings History Library with `<video>` playback preview, disk quota gauge, local WebM download, deletion, and crash recovery.
  - Clean `00:00:00` timer reset between sessions and a single brief `"Recording saved locally"` notification after storage completion.

---

## 3. Screenshots (Placeholders)

- *Main Extension Popup — Source Selection & Audio Controls*: `docs/screenshots/popup-placeholder.png`
- *Entire Screen Selection Window*: `docs/screenshots/screen-selector-placeholder.png`
- *Studio Dashboard & Recordings Library*: `docs/screenshots/dashboard-library-placeholder.png`
- *Always-on-Top Floating Controls & Google Meet Camera Bubble*: `docs/screenshots/floating-controls-placeholder.png`

---

## 4. Technology Stack

- **Extension Frontend**: HTML5, CSS3, Vanilla JavaScript (ES Modules, Manifest V3)
- **Chrome APIs**: `offscreen`, `tabCapture`, `desktopCapture`, `tabs`, `activeTab`, `storage`, `downloads`, `notifications`, `nativeMessaging`, Document Picture-in-Picture API
- **Media & Storage**: `MediaRecorder`, `MediaStream`, `getUserMedia`, Web Audio API (`AudioContext`), IndexedDB, `chrome.storage.local`
- **Optional Windows Companion**: C# (.NET Framework WinForms/Win32) & Python Win32 (`ctypes`), Chrome Native Messaging (`stdin`/`stdout` length-prefixed JSON), `SetWindowDisplayAffinity` (`WDA_EXCLUDEFROMCAPTURE`)

---

## 5. Architecture

```text
┌───────────────────────────┐     chrome.runtime      ┌──────────────────────────────┐
│  Popup / Studio Dashboard │ ──────────────────────► │  Background Service Worker   │
└───────────────────────────┘                         │  (State, Lifecycle, Native   │
                                                      │   Messaging, Notifications)  │
        ┌─────────────────────────────┐               └──────────────┬───────────────┘
        │ Entire Screen Setup Window  │                              │
        │ (screen-selector.html)      │ ◄────────────────────────────┤
        └──────────────┬──────────────┘                              │
                       │ desktopCapture                              ├──► Offscreen Document
                       ▼                                             │    (chrome.tabCapture)
        ┌─────────────────────────────┐                              │
        │ MediaRecorder + AudioMixer  │ ─────────────────────────────┼──► IndexedDB Chunks
        └─────────────────────────────┘                              │    & Local WebM Export
                                                                     │
        ┌────────────────────────────────────────────────────────────▼────────────────┐
        │ Floating Controls:                                                          │
        │  • Windows Native Companion (WDA_EXCLUDEFROMCAPTURE) via Native Messaging   │
        │  • Automatic Fallback: Document Picture-in-Picture / Extension Popup        │
        └─────────────────────────────────────────────────────────────────────────────┘
```

### Repository Structure

```text
MeetCapture/
├── manifest.json
├── .gitignore
├── README.md
├── assets/icons/
├── background/
│   └── service-worker.js
├── companion/
│   ├── Program.cs
│   ├── meetcapture_controls.py
│   ├── build-companion.ps1
│   ├── install-companion.ps1
│   ├── uninstall-companion.ps1
│   └── com.meetcapture.controls.template.json
├── content/
│   └── meet-camera-bubble.js
├── css/
│   ├── pages.css
│   └── theme.css
├── dashboard/
│   ├── dashboard.html
│   ├── dashboard.css
│   └── dashboard.js
├── floating-controls/
│   ├── floating-controls.html
│   ├── floating-controls.css
│   └── floating-controls.js
├── js/
│   ├── audio-manager.js
│   ├── constants.js
│   ├── download-manager.js
│   ├── mic-helper.js
│   ├── pip-controls.js
│   ├── recorder.js
│   ├── storage-manager.js
│   └── tab-manager.js
├── offscreen/
│   ├── offscreen.html
│   ├── offscreen.css
│   └── offscreen.js
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── recordings/
│   ├── recordings.html
│   ├── recordings.css
│   └── recordings.js
├── screen-selector/
│   ├── screen-selector.html
│   ├── screen-selector.css
│   └── screen-selector.js
├── settings/
│   ├── settings.html
│   ├── settings.css
│   └── settings.js
└── tests/
    ├── validate_extension.py
    ├── e2e_chrome_test.py
    ├── test_pip_always_on_top.py
    ├── test_tab_capture_and_audio.py
    ├── test_screen_mic_edge_cases.py
    ├── test_native_companion_exclusion.py
    └── test_full_regression.py
```

---

## 6. Installation Instructions

### A. Load the Chrome Extension

1. Clone or download this repository to a local folder.
2. Open Google Chrome (version 116 or newer recommended) and go to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `MeetCapture` directory (containing `manifest.json`).
5. Pin **MeetCapture** from the Chrome Extensions toolbar menu.

### B. Install the Optional Windows Native Companion

The Windows native companion is **optional** and only needed on Windows 10 (v2004+) / Windows 11 when you want floating controls hidden from Entire Screen recordings. If it is not installed, MeetCapture automatically falls back to Chrome's Document Picture-in-Picture controls.

1. Ensure the extension is loaded in Chrome (`chrome://extensions`) and note its 32-character Extension ID.
2. Run in PowerShell from the repository root (no Administrator privileges required; installs under `HKCU`):
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\companion\install-companion.ps1
   ```
   Or provide the Extension ID explicitly:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\companion\install-companion.ps1 -ExtensionId <your-32-char-extension-id>
   ```
3. Reload MeetCapture in `chrome://extensions` if already running.

To uninstall cleanly:
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\companion\uninstall-companion.ps1
```

---

## 7. How Recording & Capture Exclusion Work

### Entire Screen Recording Flow
1. Select **Entire Screen** in the Popup or Studio Dashboard and click **Start Recording**.
2. MeetCapture opens the centered **Select Your Entire Screen** window (`screen-selector/screen-selector.html`) displaying microphone and system audio readiness.
3. Clicking **Select Entire Screen** triggers Chrome's native sharing picker directly within the user gesture.
4. Once you select a monitor and click **Share**, recording starts, microphone + system audio are mixed cleanly, and the floating controls open (using the native excluded companion if installed, or Document PiP fallback otherwise).

### Microphone & System Audio Setup
- **Microphone**: Enable the Microphone toggle in Popup, Settings, or the Entire Screen selection window. Initial microphone permission prompts cleanly via a full extension window (`settings/settings.html` or `screen-selector/screen-selector.html`). If permission is denied, MeetCapture displays a clear notice rather than silently dropping audio.
- **System / Tab Audio**:
  - For **Chrome Tab**, `chrome.tabCapture` captures tab audio and routes it once to local speakers (because `tabCapture` mutes local tab output by design).
  - For **Entire Screen**, check **"Also share system audio"** inside Chrome's native sharing picker where supported by your OS. Desktop audio is mixed into the recording without routing back to speakers.

### How Capture Exclusion Works
Chrome does not provide an API to exclude a Chrome-owned window (`documentPictureInPicture` or extension popup) from `displaySurface: 'monitor'` capture, and Windows restricts `SetWindowDisplayAffinity` to the process that owns the window (`HWND`).
- MeetCapture's companion creates its own Always-on-Top window and calls `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)` inside its own process, then communicates Pause/Resume/Stop/Timer state strictly over Chrome Native Messaging (`stdin`/`stdout` JSON).
- On systems with Windows 11 Smart App Control enforcing execution of newly compiled unsigned `.exe` binaries, `install-companion.ps1` preserves OS security policies (never disabling Smart App Control) and automatically configures a signed `pythonw.exe` Native Messaging launcher for `companion/meetcapture_controls.py` when Python is available.

---

## 8. Building the Native Companion

To build `companion/meetcapture-controls.exe` manually using Windows' built-in .NET Framework C# compiler:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\companion\build-companion.ps1
```

This compiles `companion/Program.cs` with `/target:winexe` into `companion/meetcapture-controls.exe` with no external SDK or NuGet dependencies.

---

## 9. Testing

1. **Static & Manifest V3 validation**:
   ```bash
   python -m pytest tests/validate_extension.py -v
   ```
2. **Real Windows Chrome suites** (requires Google Chrome and Python packages `httpx`, `websockets`, `pytest`):
   - `python tests/e2e_chrome_test.py` — Offscreen MV3 lifecycle, IndexedDB storage, WebM export, Meet camera bubble
   - `python tests/test_pip_always_on_top.py` — Document Picture-in-Picture fallback Always-on-Top verification
   - `python tests/test_tab_capture_and_audio.py` — Toolbar popup `chrome.tabCapture` & WebM audio burst waveform verification
   - `python tests/test_screen_mic_edge_cases.py` — Mic disabled, Mic denied, and mixed system+mic PCM checks
   - `python tests/test_native_companion_exclusion.py` — Native companion `WDA_EXCLUDEFROMCAPTURE` & WebM frame verification
   - `python tests/test_full_regression.py` — Full multi-mode Windows UIA regression suite

---

## 10. Privacy & Security

- **100% Local**: Recordings, chunks, metadata, and preferences live strictly in local IndexedDB and `chrome.storage.local`. Zero external APIs, servers, analytics, or uploads exist.
- **Template-Based Native Messaging Host**: Only `companion/com.meetcapture.controls.template.json` is stored in source control. The generated host manifest locks `allowed_origins` strictly to your local Extension ID.
- **No Network Ports**: The optional native companion uses local `stdin`/`stdout` JSON pipes only — no HTTP server or TCP listener.
- **User Consent**: MeetCapture never auto-records without user action and displays participant-consent reminders on Google Meet.

---

## 11. Known Limitations

- **OS Exclusion Support**: `WDA_EXCLUDEFROMCAPTURE` requires Windows 10 (version 2004+) or Windows 11. Non-Windows platforms and setups without the companion fall back to Document PiP controls (which remain visible in Entire Screen recordings).
- **Windows Smart App Control**: Unsigned locally compiled `.exe` binaries may be blocked on Windows 11 devices enforcing Smart App Control unless signed with a trusted certificate (handled automatically via signed `pythonw.exe` fallback in `install-companion.ps1`, or via Document PiP fallback).
- **Chrome Native Picker**: Monitor and window selection always uses Chrome's built-in picker dialog; extensions cannot programmatically pre-select monitors or resize Chrome's native picker.
- **Window Audio**: Audio capture from an individual non-browser Application Window depends on OS/Chrome support and may not always include audio.

---

## 12. Future Improvements

- Signed release installer / MSIX package with Authenticode certificate for one-click companion distribution on Windows 11 Smart App Control machines.
- Optional local client-side MP4 remuxing/transcoding via WebCodecs or bundled offline WASM muxer.
- Region crop capture presets and customizable keyboard shortcuts.
