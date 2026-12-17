# Voxify — Cloudflare Workers

**Voxify** is a Cloudflare Workers + Workers AI web workbench for transcribing audio clips extracted from anime episodes into offset-adjusted **`.srt`** or **`.ass`** subtitle lines, ready for one-click copying into Aegisub or any subtitle editor.

---

## Features

- **Cloudflare Workers AI (`@cf/openai/whisper-large-v3-turbo`)**: Fast, multilingual speech-to-text with **Transcribe** and **Translate → English** modes, **Voice Activity Detection (VAD)** enabled by default to suppress BGM/SFX hallucinations, and an optional **Context / Character Names** prompt.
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
└── tests/
    ├── timecode.test.ts    # Offset parsing & formatting unit tests
    ├── subtitles.test.ts   # SRT/ASS generation & VTT fallback tests
    └── worker.test.ts      # Hono API & mocked Workers AI binding tests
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

## Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Run Wrangler Worker + Vite frontend concurrently |
| `npm run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test` | Run Vitest unit and Worker API tests |
| `npm run build` | Build static frontend assets into `dist/client` |
| `npm run dry-run` | Build assets and verify Wrangler bundle (`wrangler deploy --dry-run`) |
| `npm run deploy` | Build assets and deploy to Cloudflare Workers |

---

## License

See [LICENSE](./LICENSE).
