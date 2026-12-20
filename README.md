# Voxify — Cloudflare Workers

**Voxify** is a Cloudflare Workers + Workers AI web workbench for transcribing audio clips extracted from anime episodes into offset-adjusted **`.srt`** or **`.ass`** subtitle lines, ready for one-click copying into Aegisub or any subtitle editor.

---

## Features

- **Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`)**: Fast, multilingual speech-to-text with **Voice Activity Detection (VAD)** enabled by default to suppress BGM/SFX hallucinations and an optional **Context / Character Names** prompt. **Translate → English** transcribes timed segments with Whisper v3 Turbo (always keeping accurate segment splitting) and translates them 1-to-1 via **`@cf/google/gemma-4-26b-a4b-it`** (falling back to **`@cf/meta/m2m100-1.2b`** for any failed or omitted line) so subtitle timestamps stay intact.
- **Episode Offset Timing**: Enter the exact episode timestamp where the audio clip was cut (`HH:MM:SS.mmm`, `MM:SS.m`, `HH:MM:SS,mmm`, or raw seconds) and fine-tune with `-1s`, `-100ms`, `+100ms`, and `+1s` nudge buttons. Every subtitle timestamp is shifted automatically.
- **`.SRT` & `.ASS` Output**:
  - **`.SRT`**: Standard SubRip format (`HH:MM:SS,mmm --> HH:MM:SS,mmm`).
  - **`.ASS`**: Advanced SubStation Alpha (`H:MM:SS.cc`), defaulting to **Dialogue Lines Only** for direct pasting into Aegisub, with a toggle for **Full `.ASS` Script (`1920×1080`)** and customizable Style name.
- **Zero-Network Live Updates**: Adjusting the offset, switching between `.SRT` and `.ASS`, or editing `.ASS` options re-formats the output immediately in the browser without re-calling Workers AI.
- **Copy-First Workspace**: Editable monospace output area with `JetBrains Mono` + `Noto Sans JP` support, one-click **Copy Output**, and a secondary **Download `.srt` / `.ass`** action.
- **Client-Side 16kHz WAV Resampling & Silence-Aware Chunking**: Decodes uploaded audio (`WAV`, `MP3`, `M4A`, `FLAC`, `OGG`, `OPUS`, etc.) in the browser, resamples to 16kHz mono WAV, and automatically splits clips longer than 2 minutes on low-energy silence windows near the 90-second mark (keeping each chunk well under the 5 MB Worker ceiling).
- **Optional Passphrase & Rate Limiting**: Open by default for quick personal testing; supports an optional `ACCESS_TOKEN` Worker secret and Cloudflare's built-in `RATE_LIMITER` binding to protect your Workers AI quota on public deployments.

---

## Tech Stack

- **Runtime & AI**: Cloudflare Workers, Workers Static Assets, Workers AI (`@cf/openai/whisper-large-v3-turbo`)
- **Backend**: [Hono](https://hono.dev/) (TypeScript)
- **Frontend**: Vite + Vanilla TypeScript + Darkroom Studio CSS (see [`DESIGN.md`](./DESIGN.md))
- **Tests**: Vitest

---

## Project Structure

```text
├── index.html              # Darkroom Studio workbench UI
├── wrangler.jsonc          # Cloudflare Workers + Static Assets + AI binding config
├── DESIGN.md               # Interface & design system specification
├── src/
│   ├── shared/
│   │   ├── types.ts        # Shared TypeScript interfaces
│   │   ├── timecode.ts     # Flexible offset parser & SRT/ASS timecode formatters
│   │   └── subtitles.ts    # SRT/ASS subtitle generators & WebVTT fallback parser
│   ├── worker/
│   │   └── index.ts        # Hono API (/api/config, /api/transcribe)
│   └── client/
│       ├── audio.ts        # Browser 16kHz mono WAV resampler & chunker
│       ├── main.ts         # Workbench state, live formatting, & API integration
│       └── styles.css      # Design tokens & responsive layout
├── aegisub/
│   ├── voxify.lua          # Aegisub Automation 4 Lua 5.1 macro
│   └── voxify_cli.py       # Zero-dependency Python 3 CLI helper (ffmpeg + API)
└── tests/
    ├── timecode.test.ts    # Offset parsing & formatting unit tests
    ├── subtitles.test.ts   # SRT/ASS generation & VTT fallback tests
    ├── worker.test.ts      # Hono API & mocked Workers AI binding tests
    ├── audio.test.ts       # Silence-aware chunk splitter tests
    ├── test_voxify_cli.py  # Python CLI helper unit tests
    └── test_voxify_lua.lua # Lua 5.1 Aegisub script unit tests
```

---

## Getting Started

### Prerequisites

- Node.js 20+
- A Cloudflare account with Workers AI enabled (for live transcription and deployment)

### Install Dependencies

```bash
npm install
```

### Local Development

Log in to Wrangler (required so Workers AI can run remotely during `wrangler dev`):

```bash
npx wrangler login
npm run dev
```

This starts the Cloudflare Worker (`http://127.0.0.1:8787`) and the Vite dev server (`http://localhost:5173`, proxying `/api/*` to the Worker).

### Optional: Protect `/api/transcribe` with a Passphrase

For local development, copy `.dev.vars.example` to `.dev.vars` and uncomment `ACCESS_TOKEN`:

```bash
cp .dev.vars.example .dev.vars
```

For production on Cloudflare Workers:

```bash
npx wrangler secret put ACCESS_TOKEN
```

When `ACCESS_TOKEN` is set, the UI automatically reveals a session passphrase bar. When unset, the app is open without authentication.

---

## Aegisub Automation Script

Transcribe or translate selected lines directly inside Aegisub without leaving your subtitle editor. The integration consists of two dependency-free files under [`aegisub/`](./aegisub):

- **`aegisub/voxify.lua`** — Aegisub Automation 4 macro (Lua 5.1 / LuaJIT, built-in JSON codec).
- **`aegisub/voxify_cli.py`** — Python 3.8+ standard-library-only helper (no `pip install` needed), also shipped as prebuilt standalone **Windows (`.exe`)** and **Linux** binaries on GitHub Releases.

### Installation

#### Option A: Prebuilt Releases (Recommended — No Python Required)

1. Download the archive for your OS from **GitHub Releases** (`Voxify for Aegisub v{TAG_NAME}`):
   - **Windows:** `voxify-aegisub-v*-windows-x64.zip` (`voxify.lua` + `voxify_cli.exe`)
   - **Linux:** `voxify-aegisub-v*-linux-x64.zip` (`voxify.lua` + `voxify_cli`)
2. Extract both files directly into Aegisub's `automation/autoload/` folder:
   - **Windows:** `%APPDATA%\Aegisub\automation\autoload\`
   - **Linux:** `~/.config/aegisub/automation/autoload/` (or `~/.aegisub/automation/autoload/`)
3. In Aegisub, reload automation scripts (**Automation → Automation… → Rescan Autoload Dir**), open an audio or video file, select dialogue lines, and run **Automation → Voxify Transcribe**. `voxify.lua` auto-detects the sibling `voxify_cli.exe` / `voxify_cli` binary automatically.

#### Option B: From Source (Python 3)

1. Copy **`aegisub/voxify.lua`** and **`aegisub/voxify_cli.py`** together into Aegisub's `automation/autoload/` folder.
2. Ensure **Python 3** is installed (`python` on Windows, `python3` on Linux/macOS).
3. Reload automation scripts in Aegisub and run **Automation → Voxify Transcribe**.

#### Automated Release Builds

Pushing any Git tag triggers [`.github/workflows/release-aegisub.yml`](./.github/workflows/release-aegisub.yml), which runs the Python & Lua 5.1 test suites, builds standalone `--onefile` executables with PyInstaller on `windows-latest` and `ubuntu-24.04`, bundles flat OS-specific `.zip` archives with `voxify.lua`, generates `SHA256SUMS.txt`, and publishes a GitHub Release titled `Voxify for Aegisub v{TAG_NAME}` (normalizing leading `v`/`V` so both `1.0.0` and `v1.0.0` produce `Voxify for Aegisub v1.0.0`).

### Usage & Features

- **Audio Guard:** Cancels cleanly if no audio track is loaded (or if audio is `?dummy`). Resolves `?video` and relative paths automatically.
- **Non-Destructive Appending:** Original selected lines are never overwritten:
  - **Per selected line:** Appends a transcribed copy directly after each selected line using that line's `[start, end]`.
  - **Span / Auto-segment:** Extracts `[min start, max end]` across your selection, splits on low-energy silence windows near 90s if longer than 2 minutes, and appends Whisper-timed lines after the selection.
- **Language Auto-Detection:** Defaults to `Auto-detect` — `voxify_cli.py` reads the first audio stream's language tag via `ffprobe` (e.g. `jpn` → `ja`), falling back to Whisper auto-detection if untagged. You can also override it in the dropdown.
- **VAD & Prompt:** `vad_filter` is always sent as `true`. An optional multi-line **Initial Prompt** box lets you pass anime character names and terminology (newlines are flattened to spaces automatically).
- **File Pickers (`Browse Helper` / `Browse FFmpeg`):** Use the bottom **`Browse Helper`** and **`Browse FFmpeg`** buttons to open Aegisub's OS file selector for `voxify_cli` / `voxify_cli.exe` / `voxify_cli.py` and `ffmpeg` — picking a file updates the path, auto-saves it, and re-opens the dialog pre-filled.
- **Built-in FFmpeg Downloader:** Click **`ffmpeg doesn't exist`** in the dialog to download static FFmpeg + FFprobe into `<config_dir>/bin/` and save the path automatically:
  - **Windows:** `shinchiro/mpv-winbuild-cmake` (auto-fetches `7zr.exe` if 7-Zip isn't installed, matching MPV's `updater.ps1` approach).
  - **Linux:** `BtbN/FFmpeg-Builds` static GPL `.tar.xz`.
  - **macOS:** `evermeet.cx` static release `.zip`.
- **Config Persistence:** Auto-saved on every action (`Transcribe`, `Browse Helper`, `Browse FFmpeg`, and `ffmpeg doesn't exist`) under the `"voxify"` key in a dedicated file so it never collides with Aegisub's own `config.json`:
  - **Windows:** `%APPDATA%\aegisub\config\voxify_workers.json`
  - **Linux / macOS:** `~/.config/aegisub/config/voxify_workers.json`

### Standalone CLI Usage

`voxify_cli.py` can also be invoked directly from a terminal:

```bash
python3 aegisub/voxify_cli.py \
  --audio episode01.mkv \
  --start-ms 754500 \
  --end-ms 798200 \
  --api-url https://your-worker.workers.dev/api/transcribe \
  --task transcribe \
  --language auto
```

---

## Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Run Wrangler Worker + Vite frontend concurrently |
| `npm run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test` | Run Vitest unit and Worker API tests |
| `python3 -m unittest discover -s tests -p "test_*.py" -v` | Run Python CLI helper unit tests |
| `lua5.1 tests/test_voxify_lua.lua` | Run Lua 5.1 Aegisub script unit tests |
| `npm run build` | Build static frontend assets into `dist/client` |
| `npm run dry-run` | Build assets and verify Wrangler bundle (`wrangler deploy --dry-run`) |
| `npm run deploy` | Build assets and deploy to Cloudflare Workers |

---

## License

See [LICENSE](./LICENSE).
