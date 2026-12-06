# Whop Video Downloader (Chromium MV3 Extension)

Archive videos from Whop courses, digital products, and community posts directly to your machine as local `.mp4` files—with in-browser adaptive stream assembly and zero external server uploads.

| Resource | Link |
| --- | --- |
| Chrome Web Store | [Install from Chrome Web Store](https://chromewebstore.google.com/detail/whop-video-downloader/obiiijgnmblffcopbdfpdlmbdkgmblgf) |
| Official App Page | [apps.serp.co/whop-video-downloader](https://apps.serp.co/whop-video-downloader) |
| Current Release | `v4.0.20` (Manifest V3) |
| Support & Docs | [help.serp.store](https://help.serp.store/en/) |

> **Free trial included:** Start with 3 free downloads (no credit card required) to test your Whop courses before choosing a plan.

---

## Supported Whop Video Streams

Whop delivers course modules and product videos primarily via Mux adaptive streaming and Whop asset hosts. This extension captures streams directly inside your active Whop tab (including nested experience iframes):

- **Mux adaptive HLS streams** (`stream.mux.com`, `image.mux.com`, `*.mux.com`)
- **Whop native media & course assets** (`whop.com`, `*.whop.com`, `assets.whop.com`)
- **Multi-resolution selection** when a master `.m3u8` playlist exposes multiple renditions (e.g., 720p, 1080p)

All segments are fetched using your browser's existing Whop session and remuxed into a single playable `.mp4` container locally via an offscreen worker.

---

## Installation

### Option 1 — Chrome Web Store (Recommended)

Works on Chrome, Brave, Microsoft Edge, Opera, Vivaldi, and Arc:

1. Open the [Chrome Web Store page](https://chromewebstore.google.com/detail/whop-video-downloader/obiiijgnmblffcopbdfpdlmbdkgmblgf).
2. Click **Add to Chrome** and pin the icon to your toolbar.
3. Open a Whop course lesson or product page you have access to, sign in through the popup, and click **Download**.

### Option 2 — Load Unpacked From Source

The complete Manifest V3 extension source is located in [`extension/`](./extension).

```bash
git clone https://github.com/GanjaFarmer/whop-video-downloader.git
cd whop-video-downloader
```

1. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and choose the `extension/` folder.

To validate `manifest.json` and build a local Chromium `.zip` package:

```bash
node scripts/package-extension.mjs
```

Output archive: `dist/whop-video-downloader-v4.0.20-chromium.zip`.

---

## Technical Architecture

1. **Frame-aware content scripts (`content-enhanced.js`, `download-manager/inline-manager.js`)**  
   Because Whop renders many course apps inside embedded frames on `*.whop.com`, `content-enhanced.js` runs with `all_frames: true` to discover Mux and native video streams while `inline-manager.js` renders a single unified download manager in the top frame.
2. **MV3 Service Worker (`background-enhanced.js`)**  
   Coordinates detected stream URLs per tab, manages OTP authentication and trial reservations (`auth.js`, `trial-reservation.js`), and dispatches download jobs.
3. **Offscreen MP4 Remuxing (`offscreen.html`, `offscreen.js`, `modules/serp-stream-engine/`)**  
   Uses Chrome's Offscreen Documents API together with SERP Stream Engine 1.1.0 and [Mediabunny](https://mediabunny.dev/) 1.66.0 to convert fragmented HLS/DASH segments into standard `.mp4` files locally, storing intermediate buffers in IndexedDB (`indexed-db.js`) before handing the finished file to `chrome.downloads`.

---

## Repository Structure

```text
.
├── extension/                     # Load-unpacked Manifest V3 extension root
│   ├── manifest.json              # MV3 manifest (v4.0.20)
│   ├── background-enhanced.js     # Service worker & job orchestration
│   ├── content-enhanced.js        # All-frame Whop & Mux stream detector
│   ├── popup.html / popup-enhanced.js
│   ├── offscreen.html / offscreen.js  # Local HLS/DASH remuxing host
│   ├── download-manager/          # Top-frame queue & progress overlay
│   ├── auth/                      # Email OTP sign-in & entitlement sync
│   └── modules/                   # HLS/DASH adapters & Mediabunny (MPL-2.0)
├── scripts/
│   └── package-extension.mjs      # Validates manifest & builds Chromium zip
├── CHANGELOG.md
└── LICENSE
```

---

## Permissions Explained

Whop Video Downloader intentionally requests a minimal Manifest V3 permission set:

| Permission | Purpose |
| --- | --- |
| `downloads` | Writes the completed `.mp4` file into your browser's Downloads directory. |
| `activeTab`, `tabs`, `scripting` | Inspects the active Whop tab for playable course media and injects the inline download manager. |
| `storage` | Persists auth state, trial status, and local extension settings. |
| `offscreen` | Executes local HLS/DASH-to-MP4 remuxing inside an isolated offscreen document. |

Host permissions are scoped exclusively to `whop.com` / `assets.whop.com`, Mux streaming hosts (`*.mux.com`), and SERP auth/update endpoints.

---

## Troubleshooting

| Issue | Resolution |
| --- | --- |
| **Popup shows no detected videos yet** | Start playback for a couple of seconds so the Whop player requests its Mux `.m3u8` playlist, then reopen the popup. |
| **Clicking Download asks to sign in** | Enter your email in the extension popup to receive a one-time verification code and activate your 3-download free trial or subscription. |
| **Audio/video finishes fetching but file hasn't appeared yet** | Wait a few seconds while the offscreen document finishes muxing the MP4 tracks into one file before closing the browser. |
| **Multiple renditions appear for the same lesson** | Select the highest resolution label (for example `1080p`) from the quality picker before clicking Download. |

Need help with your account or a specific Whop course layout? Reach us at [help.serp.store](https://help.serp.store/en/).

---

## License & Third-Party Notices

- SERP proprietary files are governed by the [SERP Apps Source-Available Distribution License](./LICENSE).
- Bundled **Mediabunny 1.66.0** is licensed separately under **MPL-2.0**; see [`extension/modules/serp-stream-engine/THIRD_PARTY_NOTICES.txt`](./extension/modules/serp-stream-engine/THIRD_PARTY_NOTICES.txt).
- Only download course videos you are authorized to access for personal offline viewing.
