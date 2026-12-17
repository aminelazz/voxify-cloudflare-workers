# Voxify — Interface & Design System (`DESIGN.md`)

> **Product:** Voxify (Cloudflare Workers + Workers AI)  
> **Purpose:** Fast, precision transcription of audio clips extracted from anime episodes into offset-adjusted `.srt` and `.ass` subtitle lines, optimized for immediate inspection and one-click copying into subtitle editors (e.g., Aegisub).

---

## 1. Design Philosophy & Aesthetic Direction

Voxify is a **precision fansub & audio mastering workbench**, not a generic marketing SaaS page. Users are typically anime editors, fansubbers, and transcribers working with cut audio segments who care about speed, timecode accuracy, and frictionless copy-paste workflows.

- **Theme:** **Darkroom Studio** — deep ink-slate surfaces with subtle 1px hairline borders, crisp typographic hierarchy, and zero visual clutter.
- **Tactile & Functional:** Every control maps directly to the 4-step workflow (*Upload → Set Offset → Choose Format & Transcribe → Copy Output*).
- **Zero-Latency Re-formatting:** Switching between `.srt` and `.ass` or tweaking the offset timecode updates the output preview live without re-running Workers AI transcription.
- **Copy-First Output:** The subtitle output area is the visual centerpiece of the screen, styled like a refined code/subtitle editor with a prominent **Copy** action (and **Download** as a secondary convenience).

---

## 2. Color Palette & Design Tokens

### Surface & Border Tokens
| Token | Hex | Usage |
| :--- | :--- | :--- |
| `--bg-canvas` | `#090B10` | Main application background |
| `--bg-surface` | `#11141D` | Primary panels (Controls card, Output workspace) |
| `--bg-elevated` | `#181C28` | Inputs, audio player bar, segmented control track, hover surfaces |
| `--bg-output` | `#0D1017` | Monospace subtitle output area background |
| `--border-subtle` | `#232838` | Hairline dividers, panel outlines |
| `--border-active` | `#3B445E` | Focused inputs, active dropzone hover |

### Brand & Semantic Tokens
| Token | Hex | Usage |
| :--- | :--- | :--- |
| `--accent-primary` | `#E85D4A` | Primary CTA ("Transcribe Audio"), recording/active indicators (inspired by studio rec LED / hanko vermilion) |
| `--accent-primary-hover` | `#F26D5B` | Primary button hover state |
| `--accent-primary-muted` | `rgba(232, 93, 74, 0.14)` | Active format pill tint, dropzone drag-over fill |
| `--accent-timecode` | `#38BDF8` | Timecodes, offset badge, live-sync indicator |
| `--status-success` | `#34D399` | "Copied!" confirmation, transcription complete |
| `--status-warning` | `#FBBF24` | Audio duration/size warnings |
| `--status-error` | `#F87171` | Invalid file, offset format error, API error banners |

### Text Tokens
| Token | Hex | Usage |
| :--- | :--- | :--- |
| `--text-primary` | `#F1F5F9` | Headings, subtitle dialogue text, primary labels |
| `--text-secondary` | `#94A3B8` | Helper text, metadata (file size, duration, line count) |
| `--text-muted` | `#64748B` | Placeholders, line numbers, keyboard shortcut hints |

---

## 3. Typography

| Role | Font Family | Weights | Notes |
| :--- | :--- | :--- | :--- |
| **UI & Headings** | `Inter`, system-ui, sans-serif | `400`, `500`, `600` | Clean geometric legibility; tight tracking (`-0.02em`) on headings |
| **Timecodes & Subtitles** | `JetBrains Mono`, `Fira Code`, monospace | `400`, `500` | Always enable `font-variant-numeric: tabular-nums` so timestamps align vertically |
| **CJK / Japanese Dialogue** | `Noto Sans JP`, `Hiragino Kaku Gothic ProN`, sans-serif | `400`, `500` | Fallback stack on the output pane so Japanese kanji/kana render cleanly alongside monospace timecodes |

### Type Scale
- **App Title:** `16px` / `600` (compact studio header)
- **Section Labels:** `11px` / `600`, uppercase, `letter-spacing: 0.08em`, `--text-secondary`
- **Body / Controls:** `14px` / `400–500`
- **Timecode Input:** `18px` / `500` monospace, `tabular-nums`
- **Subtitle Output:** `13.5px` / `400` monospace, `line-height: 1.65`

---

## 4. Layout & Spatial Architecture

The interface is a **single-screen, viewport-fitted workbench** (no unnecessary page scrolling on desktop) with a clean asymmetric 2-column split.

```text
+------------------------------------------------------------------------------+
|  [●] VOXIFY   Anime Audio → Subtitles          [Workers AI • Whisper]  [?]   |  56px Header
+------------------------------------------------------------------------------+
|  LEFT PANEL (400px–440px)          |  RIGHT PANEL (Fluid 1fr)                |
|  Controls & Configuration          |  Subtitle Output Workspace              |
|                                    |                                         |
|  1. AUDIO SOURCE                   |  [ .SRT ]  14 lines  00:12:34 → 00:13:18|
|  +------------------------------+  |           [Download]  [ Copy Output ]   |
|  |  Drop anime audio clip here  |  |  +-----------------------------------+  |
|  |  WAV, MP3, M4A, FLAC, OGG    |  |  | 1                                 |  |
|  +------------------------------+  |  | 00:12:34,500 --> 00:12:37,220     |  |
|  (or loaded file card + player)    |  |  | 君の名前は？                        |  |
|                                    |  |                                   |  |
|  2. EPISODE OFFSET TIMING          |  | 2                                 |  |
|  +------------------------------+  |  | 00:12:37,800 --> 00:12:40,150     |  |
|  |  00 : 12 : 34 . 500   [Reset]|  |  | 俺はただの人間じゃない。            |  |
|  +------------------------------+  |  |                                   |  |
|  [-1s] [-100ms] [+100ms] [+1s]     |  |                                   |  |
|  Clip 00:00:02.15 → Ep 00:12:36.65 |  |                                   |  |
|                                    |  |                                   |  |
|  3. OUTPUT FORMAT & OPTIONS        |  |                                   |  |
|  +--------------+---------------+  |  |                                   |  |
|  |    .SRT      |     .ASS      |  |  |                                   |  |
|  +--------------+---------------+  |  |                                   |  |
|  [ASS Mode: Dialogue Only | Full]  |  |                                   |  |
|  Language: [ Japanese (ja)  v ]    |  |                                   |  |
|                                    |  |                                   |  |
|  +------------------------------+  |  +-----------------------------------+  |
|  |     ▶  Transcribe Audio      |  |  Offset: +00:12:34.500 (live) • UTF-8   |
|  +------------------------------+  |                                         |
+------------------------------------------------------------------------------+
```

### Responsive Behavior
- **Desktop (`>= 1024px`):** Fixed 2-column grid (`grid-template-columns: 420px 1fr`), `100vh` viewport height with internal scroll inside the Output Area.
- **Tablet / Mobile (`< 1024px`):** Single-column stacked layout; Controls Panel on top, Output Workspace directly below with a minimum height of `420px`.

---

## 5. Component Specifications

### 5.1 Top Navigation Bar
- Height: `56px`, background `--bg-surface`, bottom border `1px solid --border-subtle`.
- **Left:** Minimal geometric logo mark (waveform/subtitle bar icon in `--accent-primary`) + `VOXIFY` wordmark.
- **Right:** Subtle status pill showing the Cloudflare Workers AI model (e.g., `Whisper • Workers AI`) and a compact info/shortcut popover trigger.

### 5.2 Audio Upload Dropzone & Loaded File Card
- **Empty State:**
  - Dashed `1.5px` border (`--border-subtle`), rounded `12px`, `24px` vertical padding.
  - Drag-over state transitions border to `--accent-primary` with `--accent-primary-muted` fill.
  - Displays accepted formats (`MP3`, `WAV`, `M4A`, `FLAC`, `OGG`, `OPUS`) and max file size hint.
- **Loaded State (replaces dropzone cleanly):**
  - Elevated card (`--bg-elevated`) with file icon, truncated filename, file size, and detected duration (e.g., `00:43.74`).
  - **Compact Inline Audio Preview:** Play/pause toggle + thin progress scrubber + current time so the user can double-check the exact clip before transcribing.
  - **Remove / Replace** icon button (`×`) in the top-right corner.

### 5.3 Episode Offset Timing Control
- Purpose: Defines the exact start timestamp where the audio clip was cut from the anime episode. Every transcribed segment's `start` and `end` time is shifted by this offset.
- **Input Field:**
  - Monospace `HH:MM:SS.mmm` input (default `00:00:00.000`) with a subtle clock/offset icon on the left and a `Reset` text button on the right (visible when offset ≠ 0).
  - Accepts flexible paste/entry formats (e.g. `12:34.5`, `0:12:34.50`, `00:12:34,500`, or raw seconds like `754.5`) and normalizes cleanly on blur.
- **Quick Nudge Bar:**
  - Row of 4 compact pill buttons: `-1s`, `-100ms`, `+100ms`, `+1s` for fine-tuning sync by ear/eye without re-typing.
- **Live Preview Hint:**
  - Muted monospace micro-line below the input: `00:00:00.000 → 00:12:34.500` in `--accent-timecode` so the user has instant confirmation the offset is parsed correctly.

### 5.4 Output Format & Transcription Options
- **Format Segmented Control (`.SRT` / `.ASS`):**
  - Two-option pill switcher (`--bg-elevated` track, active segment highlighted with `--bg-surface` + subtle border + `--accent-primary` indicator dot).
  - **`.SRT`:** Standard SubRip format (`HH:MM:SS,mmm --> HH:MM:SS,mmm`).
  - **`.ASS`:** Advanced SubStation Alpha format (`H:MM:SS.cc`, centisecond precision).
- **Conditional `.ASS` Sub-Options (shown smoothly only when `.ASS` is active):**
  - **Output Scope toggle:**
    - `Dialogue Lines Only` *(default — ideal for pasting directly into an existing Aegisub script)*: outputs `Dialogue: 0,0:12:34.50,0:12:37.22,Default,,0,0,0,,...`
    - `Full .ASS File`: prepends `[Script Info]`, `[V4+ Styles]`, and `[Events]` headers.
  - **Style Name input:** Compact inline input, default `Default` (e.g., users can set `Main`, `Sign`, `ED`).
- **Language Selector:**
  - Compact dropdown: `Auto-detect`, `Japanese (ja)`, `English (en)`, `Arabic (ar)`, `French (fr)`, `Spanish (es)`, etc. (default `Japanese (ja)` or `Auto-detect`).

### 5.5 Primary Action Button ("Transcribe Audio")
- Full-width, `44px` height, `10px` radius, background `--accent-primary`, crisp white `500` text.
- **States:**
  - `Disabled`: Reduced opacity (`0.45`), non-interactive when no audio file is selected.
  - `Ready`: Solid `--accent-primary`, subtle hover lift/brighten.
  - `Transcribing`: Animated subtle shimmer/spinner + phase label (`Uploading audio…` → `Transcribing via Workers AI…`).
  - `Complete`: Label updates to `Re-transcribe` (secondary/outline style or subtle accent) while the user focuses on the output pane.

### 5.6 Subtitle Output Workspace (Hero Copy Area)
- **Header Toolbar:**
  - **Left:** Active format badge (`.SRT` or `.ASS`), segment count (`14 lines`), and shifted episode range (`00:12:34.500 → 00:13:18.240`).
  - **Right:**
    - **Secondary Button:** `Download .srt` / `Download .ass` (ghost/outline button, downloads using `<original-filename>.<ext>`).
    - **Primary Action Button:** `Copy Output` (high-contrast button; turns `--status-success` with checkmark `Copied!` for 2 seconds after click).
- **Output Text Area:**
  - Deep `--bg-output` container with subtle inner border, full remaining height, smooth vertical scrolling.
  - Editable monospace `<textarea>` (with `spellcheck="false"`, `wrap="off"` or optional wrap toggle) so users can both **select/copy freely** and **make quick inline edits** (e.g., fixing a character name or punctuation) before clicking Copy.
  - **Empty State:** Centered minimal guide showing the 3-step flow and a faint dimmed example of an offset `.srt` / `.ass` snippet so the workspace feels purposeful before the first run.
  - **Loading State:** Animated monospace skeleton lines mimicking SRT/ASS block rhythm + elapsed timer.
  - **Error State:** Clear inline alert banner at the top of the output pane with the Worker/AI error message and a `Retry` button.
- **Footer Status Bar:**
  - Left: Live offset badge (`Offset +00:12:34.500 applied`) — pulses briefly in `--accent-timecode` whenever the user adjusts the offset or switches `.SRT`/`.ASS`.
  - Right: Character count, line count, and `UTF-8` encoding indicator.

---

## 6. Subtitle Formatting Rules (UI & Generator Contract)

To ensure clean, Aegisub-compatible output:

### `.SRT` Format
- Millisecond precision with comma separator: `HH:MM:SS,mmm`
- Sequential 1-based index, blank line between cues:
  ```srt
  1
  00:12:34,500 --> 00:12:37,220
  Sample transcribed anime line.
  ```

### `.ASS` Format
- Centisecond precision (rounded/truncated to 2 decimal places) with single-digit hour: `H:MM:SS.cc`
- **Dialogue Only mode:**
  ```ass
  Dialogue: 0,0:12:34.50,0:12:37.22,Default,,0,0,0,,Sample transcribed anime line.
  ```
- **Full Script mode:** Includes standard `[Script Info]` (`ScriptType: v4.00+`, `PlayResX: 1920`, `PlayResY: 1080`), `[V4+ Styles]` with the selected style name, and `[Events]` `Format:` header followed by the `Dialogue:` lines.

---

## 7. Interaction & Micro-UX Details

1. **Instant Offset & Format Switching:** Store the raw timestamped segments returned by Cloudflare Workers AI in client state. Any change to the **offset timing**, **`.SRT` / `.ASS` extension**, or **ASS style/scope** immediately regenerates the text in the Output Area with zero network calls.
2. **Inline Edit Protection:** If the user manually edits text inside the Output Area and then tweaks the offset, show a subtle non-blocking hint or only re-sync timestamps (or offer a `Reset edits` button).
3. **Keyboard Accessibility:**
   - Focus rings (`2px solid --accent-timecode`, `offset: 2px`) on all interactive elements.
   - `Ctrl/Cmd + Enter` triggers transcription when a file is loaded.
4. **Motion:** Subtle, fast transitions (`150ms ease-out`) for format toggles, copy confirmation, and loading states. Respect `prefers-reduced-motion`.
