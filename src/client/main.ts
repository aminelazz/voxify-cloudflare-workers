import { formatSubtitles } from '../shared/subtitles';
import {
  formatDisplayTimecode,
  formatShortDuration,
  parseOffsetToMs,
} from '../shared/timecode';
import type {
  AssMode,
  ConfigResponse,
  SubtitleFormat,
  TranscribeResponse,
  TranscribeTask,
  TranscriptSegment,
} from '../shared/types';
import { formatFileSize, prepareAudioChunks } from './audio';

const SESSION_TOKEN_KEY = 'voxify_access_token';

interface AppState {
  file: File | null;
  fileUrl: string | null;
  fileDurationSec: number;
  offsetMs: number;
  offsetValid: boolean;
  format: SubtitleFormat;
  assMode: AssMode;
  assStyleName: string;
  segments: TranscriptSegment[];
  detectedLanguage: string | null;
  manualEdited: boolean;
  isTranscribing: boolean;
  authRequired: boolean;
}

const state: AppState = {
  file: null,
  fileUrl: null,
  fileDurationSec: 0,
  offsetMs: 0,
  offsetValid: true,
  format: 'srt',
  assMode: 'dialogue-only',
  assStyleName: 'Default',
  segments: [],
  detectedLanguage: null,
  manualEdited: false,
  isTranscribing: false,
  authRequired: false,
};

// DOM elements
const helpToggle = document.getElementById('help-toggle') as HTMLButtonElement;
const helpPopover = document.getElementById('help-popover') as HTMLDivElement;

const authBar = document.getElementById('auth-bar') as HTMLDivElement;
const accessTokenInput = document.getElementById('access-token-input') as HTMLInputElement;

const dropzone = document.getElementById('dropzone') as HTMLDivElement;
const fileInput = document.getElementById('audio-file-input') as HTMLInputElement;
const fileCard = document.getElementById('file-card') as HTMLDivElement;
const fileNameEl = document.getElementById('file-name') as HTMLDivElement;
const fileMetaEl = document.getElementById('file-meta') as HTMLDivElement;
const removeFileBtn = document.getElementById('remove-file-btn') as HTMLButtonElement;
const audioPreview = document.getElementById('audio-preview') as HTMLAudioElement;

const offsetInputWrap = document.getElementById('offset-input-wrap') as HTMLDivElement;
const offsetInput = document.getElementById('offset-input') as HTMLInputElement;
const offsetResetBtn = document.getElementById('offset-reset-btn') as HTMLButtonElement;
const offsetPreview = document.getElementById('offset-preview') as HTMLDivElement;
const offsetPreviewTarget = document.getElementById('offset-preview-target') as HTMLElement;
const nudgeButtons = document.querySelectorAll<HTMLButtonElement>('[data-nudge]');

const fmtButtons = document.querySelectorAll<HTMLButtonElement>('[data-format]');
const assOptionsEl = document.getElementById('ass-options') as HTMLDivElement;
const assModeButtons = document.querySelectorAll<HTMLButtonElement>('[data-ass-mode]');
const assStyleInput = document.getElementById('ass-style-input') as HTMLInputElement;

const languageSelect = document.getElementById('language-select') as unknown as HTMLSelectElement;
const taskSelect = document.getElementById('task-select') as unknown as HTMLSelectElement;
const vadCheckbox = document.getElementById('vad-checkbox') as HTMLInputElement;
const promptInput = document.getElementById('prompt-input') as HTMLInputElement;

const transcribeBtn = document.getElementById('transcribe-btn') as HTMLButtonElement;
const transcribeBtnLabel = document.getElementById('transcribe-btn-label') as HTMLSpanElement;
const btnSpinner = document.getElementById('btn-spinner') as HTMLSpanElement;
const progressTrack = document.getElementById('progress-track') as HTMLDivElement;
const progressFill = document.getElementById('progress-fill') as HTMLDivElement;

const outputFormatBadge = document.getElementById('output-format-badge') as HTMLSpanElement;
const outputLineCount = document.getElementById('output-line-count') as HTMLSpanElement;
const outputTimeRange = document.getElementById('output-time-range') as HTMLSpanElement;
const resetEditsBtn = document.getElementById('reset-edits-btn') as HTMLButtonElement;
const downloadBtn = document.getElementById('download-btn') as HTMLButtonElement;
const downloadBtnLabel = document.getElementById('download-btn-label') as HTMLSpanElement;
const copyBtn = document.getElementById('copy-btn') as HTMLButtonElement;
const copyBtnLabel = document.getElementById('copy-btn-label') as HTMLSpanElement;

const errorBanner = document.getElementById('error-banner') as HTMLDivElement;
const errorText = document.getElementById('error-text') as HTMLSpanElement;
const errorRetryBtn = document.getElementById('error-retry-btn') as HTMLButtonElement;

const outputEmpty = document.getElementById('output-empty') as HTMLDivElement;
const outputLoading = document.getElementById('output-loading') as HTMLDivElement;
const loadingStatusText = document.getElementById('loading-status-text') as HTMLSpanElement;
const loadingTimerEl = document.getElementById('loading-timer') as HTMLSpanElement;
const outputTextarea = document.getElementById('output-textarea') as HTMLTextAreaElement;

const offsetSyncBadge = document.getElementById('offset-sync-badge') as HTMLSpanElement;
const detectedLangBadge = document.getElementById('detected-lang-badge') as HTMLSpanElement;
const outputCharCount = document.getElementById('output-char-count') as HTMLSpanElement;

let timerInterval: number | null = null;
let copyResetTimeout: number | null = null;
let pulseTimeout: number | null = null;

function showError(message: string): void {
  errorText.textContent = message;
  errorBanner.hidden = false;
}

function clearError(): void {
  errorBanner.hidden = true;
  errorText.textContent = '';
}

function pulseSyncBadge(): void {
  offsetSyncBadge.classList.add('is-pulsing');
  if (pulseTimeout !== null) window.clearTimeout(pulseTimeout);
  pulseTimeout = window.setTimeout(() => {
    offsetSyncBadge.classList.remove('is-pulsing');
  }, 550);
}

function updateTranscribeButton(): void {
  const canRun = Boolean(state.file) && state.offsetValid && !state.isTranscribing;
  transcribeBtn.disabled = !canRun;
  btnSpinner.hidden = !state.isTranscribing;

  if (state.isTranscribing) {
    transcribeBtnLabel.textContent = 'Transcribing…';
  } else if (state.segments.length > 0) {
    transcribeBtnLabel.textContent = 'Re-transcribe Audio';
  } else {
    transcribeBtnLabel.textContent = 'Transcribe Audio';
  }
}

function updateOffsetUI(syncInputValue = false): void {
  if (syncInputValue) {
    offsetInput.value = formatDisplayTimecode(state.offsetMs);
  }
  offsetResetBtn.hidden = state.offsetMs === 0 && state.offsetValid;
  offsetInputWrap.classList.toggle('is-invalid', !state.offsetValid);

  if (!state.offsetValid) {
    offsetPreview.classList.add('is-error');
    offsetPreview.textContent = 'Invalid timecode. Try HH:MM:SS.mmm, MM:SS.m, or seconds.';
  } else {
    offsetPreview.classList.remove('is-error');
    const formatted = formatDisplayTimecode(state.offsetMs);
    offsetPreview.innerHTML = `Clip <span>00:00:00.000</span> → Ep <strong id="offset-preview-target">${formatted}</strong>`;
    offsetSyncBadge.textContent = `Offset: +${formatted}`;
  }

  updateTranscribeButton();
}

function renderOutput(forceOverwrite = false): void {
  const extUpper = state.format === 'ass' ? '.ASS' : '.SRT';
  const extLower = state.format === 'ass' ? '.ass' : '.srt';

  outputFormatBadge.textContent = extUpper;
  downloadBtnLabel.textContent = `Download ${extLower}`;

  if (state.isTranscribing) {
    outputEmpty.hidden = true;
    outputTextarea.hidden = true;
    outputLoading.hidden = false;
    copyBtn.disabled = true;
    downloadBtn.disabled = true;
    resetEditsBtn.hidden = true;
    return;
  }

  outputLoading.hidden = true;

  if (state.segments.length === 0) {
    outputEmpty.hidden = false;
    outputTextarea.hidden = true;
    outputLineCount.textContent = '0 lines';
    outputTimeRange.textContent = '—';
    outputCharCount.textContent = '0 chars';
    copyBtn.disabled = true;
    downloadBtn.disabled = true;
    resetEditsBtn.hidden = true;
    return;
  }

  outputEmpty.hidden = true;
  outputTextarea.hidden = false;

  if (!state.manualEdited || forceOverwrite) {
    const title = state.file?.name.replace(/\.[^.]+$/, '') || 'Voxify Transcription';
    const generated = formatSubtitles(state.segments, state.offsetMs, state.format, {
      mode: state.assMode,
      styleName: state.assStyleName,
      title,
    });
    outputTextarea.value = generated;
    state.manualEdited = false;
    pulseSyncBadge();
  }

  resetEditsBtn.hidden = !state.manualEdited;

  const first = state.segments[0];
  const last = state.segments[state.segments.length - 1];
  const startStr = formatDisplayTimecode(Math.round(first.start * 1000) + state.offsetMs);
  const endStr = formatDisplayTimecode(Math.round(last.end * 1000) + state.offsetMs);

  const count = state.segments.length;
  outputLineCount.textContent = `${count} ${count === 1 ? 'line' : 'lines'}`;
  outputTimeRange.textContent = `${startStr} → ${endStr}`;
  outputCharCount.textContent = `${outputTextarea.value.length.toLocaleString()} chars`;
  detectedLangBadge.textContent = state.detectedLanguage
    ? `Lang: ${state.detectedLanguage}`
    : '';

  const hasText = outputTextarea.value.trim().length > 0;
  copyBtn.disabled = !hasText;
  downloadBtn.disabled = !hasText;
}

function setSelectedFile(file: File): void {
  clearError();
  if (state.fileUrl) {
    URL.revokeObjectURL(state.fileUrl);
  }

  state.file = file;
  state.fileUrl = URL.createObjectURL(file);
  state.fileDurationSec = 0;

  fileNameEl.textContent = file.name;
  fileNameEl.title = file.name;
  fileMetaEl.textContent = `${formatFileSize(file.size)} • loading duration…`;
  audioPreview.src = state.fileUrl;

  dropzone.hidden = true;
  fileCard.hidden = false;
  updateTranscribeButton();
}

function clearSelectedFile(): void {
  if (state.fileUrl) {
    URL.revokeObjectURL(state.fileUrl);
  }
  state.file = null;
  state.fileUrl = null;
  state.fileDurationSec = 0;
  audioPreview.removeAttribute('src');
  audioPreview.load();
  fileInput.value = '';
  fileCard.hidden = true;
  dropzone.hidden = false;
  updateTranscribeButton();
}

async function runTranscription(): Promise<void> {
  if (!state.file || !state.offsetValid || state.isTranscribing) return;

  if (state.authRequired && !accessTokenInput.value.trim()) {
    showError('Please enter the Worker access passphrase above before transcribing.');
    accessTokenInput.focus();
    return;
  }

  clearError();
  state.isTranscribing = true;
  state.manualEdited = false;
  updateTranscribeButton();
  renderOutput();

  progressTrack.hidden = false;
  progressFill.style.width = '10%';
  loadingStatusText.textContent = 'Resampling audio to 16kHz mono WAV…';

  const startedAt = performance.now();
  loadingTimerEl.textContent = '0.0s';
  if (timerInterval !== null) window.clearInterval(timerInterval);
  timerInterval = window.setInterval(() => {
    const elapsed = (performance.now() - startedAt) / 1000;
    loadingTimerEl.textContent = `${elapsed.toFixed(1)}s`;
  }, 100);

  try {
    const prepared = await prepareAudioChunks(state.file);
    const totalChunks = prepared.chunks.length;
    const mergedSegments: TranscriptSegment[] = [];
    let detectedLang: string | null = null;

    const task = taskSelect.value as TranscribeTask;
    const language = languageSelect.value;
    const vadFilter = vadCheckbox.checked;
    const initialPrompt = promptInput.value.trim();
    const token = accessTokenInput.value.trim();

    for (let i = 0; i < totalChunks; i++) {
      const chunk = prepared.chunks[i];
      const pct = Math.round(15 + ((i + 0.5) / totalChunks) * 75);
      progressFill.style.width = `${pct}%`;
      const actionLabel = task === 'translate' ? 'Transcribing & translating' : 'Transcribing';
      loadingStatusText.textContent =
        totalChunks > 1
          ? `${actionLabel} chunk ${i + 1} of ${totalChunks} via Workers AI…`
          : `${actionLabel} via Workers AI…`;

      const form = new FormData();
      form.append('audio', chunk.blob, chunk.filename);
      form.append('task', task);
      form.append('language', language);
      form.append('vad_filter', String(vadFilter));
      if (initialPrompt) {
        form.append('initial_prompt', initialPrompt);
      }

      const headers: Record<string, string> = {};
      if (token) {
        headers['X-Access-Token'] = token;
      }

      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers,
        body: form,
      });

      const body = (await res.json().catch(() => ({}))) as Partial<TranscribeResponse> & {
        error?: string;
      };

      if (!res.ok) {
        if (res.status === 401) {
          state.authRequired = true;
          authBar.hidden = false;
        }
        throw new Error(body.error || `Server responded with status ${res.status}`);
      }

      if (body.detectedLanguage && !detectedLang) {
        detectedLang = body.detectedLanguage;
      }

      const chunkSegments = Array.isArray(body.segments) ? body.segments : [];
      for (const seg of chunkSegments) {
        mergedSegments.push({
          start: seg.start + chunk.startOffsetSec,
          end: seg.end + chunk.startOffsetSec,
          text: seg.text,
        });
      }
    }

    progressFill.style.width = '100%';
    state.segments = mergedSegments;
    state.detectedLanguage = detectedLang;

    if (mergedSegments.length === 0) {
      showError('No speech detected in this clip. Try disabling VAD filter or checking the audio.');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected transcription error.';
    showError(msg);
  } finally {
    if (timerInterval !== null) {
      window.clearInterval(timerInterval);
      timerInterval = null;
    }
    state.isTranscribing = false;
    progressTrack.hidden = true;
    progressFill.style.width = '0%';
    updateTranscribeButton();
    renderOutput(true);
  }
}

async function copyOutputToClipboard(): Promise<void> {
  const text = outputTextarea.value;
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
  } catch {
    outputTextarea.focus();
    outputTextarea.select();
    document.execCommand('copy');
  }

  copyBtn.classList.add('is-copied');
  copyBtnLabel.textContent = 'Copied!';
  if (copyResetTimeout !== null) window.clearTimeout(copyResetTimeout);
  copyResetTimeout = window.setTimeout(() => {
    copyBtn.classList.remove('is-copied');
    copyBtnLabel.textContent = 'Copy Output';
  }, 2000);
}

function downloadOutputFile(): void {
  const text = outputTextarea.value;
  if (!text) return;

  const ext = state.format === 'ass' ? 'ass' : 'srt';
  const baseName = state.file?.name.replace(/\.[^.]+$/, '') || 'voxify_subtitles';
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName}.${ext}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function initConfig(): Promise<void> {
  const savedToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
  if (savedToken) {
    accessTokenInput.value = savedToken;
  }

  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      const cfg = (await res.json()) as ConfigResponse;
      state.authRequired = Boolean(cfg.authRequired);
      authBar.hidden = !state.authRequired;
    }
  } catch {
    // Ignore config fetch failure during offline/static preview
  }
}

// ---------- Event Listeners ----------

// Help popover
helpToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  const nextHidden = !helpPopover.hidden;
  helpPopover.hidden = nextHidden;
  helpToggle.setAttribute('aria-expanded', String(!nextHidden));
});

document.addEventListener('click', (e) => {
  if (!helpPopover.hidden && !helpPopover.contains(e.target as Node) && e.target !== helpToggle) {
    helpPopover.hidden = true;
    helpToggle.setAttribute('aria-expanded', 'false');
  }
});

// Session passphrase storage
accessTokenInput.addEventListener('input', () => {
  sessionStorage.setItem(SESSION_TOKEN_KEY, accessTokenInput.value);
});

// Dropzone & file input
dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('is-dragover');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('is-dragover');
});

dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('is-dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) setSelectedFile(file);
});

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) setSelectedFile(file);
});

removeFileBtn.addEventListener('click', clearSelectedFile);

audioPreview.addEventListener('loadedmetadata', () => {
  if (!state.file) return;
  state.fileDurationSec = audioPreview.duration;
  const durStr = formatShortDuration(audioPreview.duration);
  const chunkNote = audioPreview.duration > 120 ? ' • auto-chunk' : '';
  fileMetaEl.textContent = `${formatFileSize(state.file.size)} • ${durStr}${chunkNote}`;
});

// Offset timing
offsetInput.addEventListener('input', () => {
  const parsed = parseOffsetToMs(offsetInput.value);
  if (parsed === null) {
    state.offsetValid = false;
  } else {
    state.offsetValid = true;
    state.offsetMs = parsed;
    if (state.segments.length > 0 && !state.manualEdited) {
      renderOutput();
    }
  }
  updateOffsetUI(false);
});

offsetInput.addEventListener('blur', () => {
  if (state.offsetValid) {
    updateOffsetUI(true);
  }
});

offsetResetBtn.addEventListener('click', () => {
  state.offsetMs = 0;
  state.offsetValid = true;
  updateOffsetUI(true);
  if (state.segments.length > 0 && !state.manualEdited) {
    renderOutput();
  }
});

nudgeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const delta = Number(btn.dataset.nudge ?? 0);
    state.offsetMs = Math.max(0, state.offsetMs + delta);
    state.offsetValid = true;
    updateOffsetUI(true);
    if (state.segments.length > 0 && !state.manualEdited) {
      renderOutput();
    }
  });
});

// Format switcher (.SRT / .ASS)
fmtButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextFormat = (btn.dataset.format as SubtitleFormat) ?? 'srt';
    state.format = nextFormat;
    fmtButtons.forEach((b) => {
      const active = b.dataset.format === nextFormat;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    });
    assOptionsEl.hidden = nextFormat !== 'ass';
    renderOutput(true);
  });
});

// ASS sub-options
assModeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextMode = (btn.dataset.assMode as AssMode) ?? 'dialogue-only';
    state.assMode = nextMode;
    assModeButtons.forEach((b) => {
      const active = b.dataset.assMode === nextMode;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', String(active));
    });
    if (state.format === 'ass') {
      renderOutput(true);
    }
  });
});

assStyleInput.addEventListener('input', () => {
  state.assStyleName = assStyleInput.value;
  if (state.format === 'ass' && state.segments.length > 0 && !state.manualEdited) {
    renderOutput();
  }
});

// Output textarea inline edits
outputTextarea.addEventListener('input', () => {
  state.manualEdited = true;
  resetEditsBtn.hidden = false;
  outputCharCount.textContent = `${outputTextarea.value.length.toLocaleString()} chars`;
  const hasText = outputTextarea.value.trim().length > 0;
  copyBtn.disabled = !hasText;
  downloadBtn.disabled = !hasText;
});

resetEditsBtn.addEventListener('click', () => {
  renderOutput(true);
});

// Actions
transcribeBtn.addEventListener('click', runTranscription);
errorRetryBtn.addEventListener('click', runTranscription);
copyBtn.addEventListener('click', copyOutputToClipboard);
downloadBtn.addEventListener('click', downloadOutputFile);

// Keyboard shortcut: Ctrl/Cmd + Enter to transcribe
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !transcribeBtn.disabled) {
    e.preventDefault();
    runTranscription();
  }
});

// Ensure unused ref doesn't trip TS strict mode
void offsetPreviewTarget;

// Initialize
updateOffsetUI(true);
renderOutput();
initConfig();
