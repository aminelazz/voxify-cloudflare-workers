#!/usr/bin/env python3
"""Voxify CLI helper for Aegisub Automation.

Zero-dependency Python 3 (stdlib only) helper that:
1. Extracts audio segments as 16kHz mono 16-bit PCM WAV using local ffmpeg.
2. Optionally detects the audio stream language tag via ffprobe.
3. Splits long (>2 min / >4.8 MB) WAV segments on low-energy silence windows.
4. Sends sequential multipart/form-data POST requests to Voxify's /api/transcribe.
5. Optionally downloads FFmpeg (Windows via shinchiro/mpv-winbuild-cmake + 7zr.exe,
   Linux via BtbN static tar.xz, macOS via evermeet.cx static zip) and updates
   voxify_workers.json.
"""

from __future__ import annotations

import argparse
import array
import json
import os
from pathlib import Path
import platform
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
import uuid
import wave
import zipfile

_LINUX_CA_CANDIDATES = (
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
)


def _get_ssl_context() -> ssl.SSLContext:
    """Return an SSL context with cross-distro Linux CA bundle fallback for PyInstaller binaries."""
    ctx = ssl.create_default_context()
    if os.name == "nt":
        return ctx
    paths = ssl.get_default_verify_paths()
    has_cafile = bool(paths.cafile and Path(paths.cafile).is_file())
    has_capath = bool(paths.capath and Path(paths.capath).is_dir())
    if not has_cafile and not has_capath:
        for candidate in _LINUX_CA_CANDIDATES:
            if Path(candidate).is_file():
                ctx.load_verify_locations(cafile=candidate)
                break
    return ctx

TARGET_SAMPLE_RATE = 16000
SINGLE_CHUNK_MAX_SEC = 120
CHUNK_DURATION_SEC = 90
MAX_CHUNK_BYTES = 4_800_000  # Safely below Worker's 5 MB MAX_CHUNK_BYTES

MIN_CHUNK_SEC = 30
SEARCH_BEFORE_SEC = 12
SEARCH_AFTER_SEC = 8
WINDOW_MS = 50
STEP_MS = 25

CONFIG_FILENAME = "voxify_workers.json"
USER_AGENT = "Mozilla/5.0 (compatible; VoxifyAegisub/1.0)"
DEFAULT_API_URL = "http://127.0.0.1:8787/api/transcribe"
MPV_WINBUILD_API = "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest"
BTBN_FFMPEG_API = "https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest"
SEVEN_ZIP_URL = "https://www.7-zip.org/a/7zr.exe"
EVERMEET_FFMPEG_URL = "https://evermeet.cx/ffmpeg/getrelease/zip"
EVERMEET_FFPROBE_URL = "https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip"

IGNORED_LANG_TAGS = {"und", "zxx", "mul", "mis", "unknown", "none", ""}

ISO639_2_TO_1: dict[str, str] = {
    "jpn": "ja",
    "eng": "en",
    "ara": "ar",
    "fra": "fr",
    "fre": "fr",
    "spa": "es",
    "kor": "ko",
    "zho": "zh",
    "chi": "zh",
    "cmn": "zh",
    "deu": "de",
    "ger": "de",
    "ita": "it",
    "por": "pt",
    "rus": "ru",
    "nld": "nl",
    "dut": "nl",
    "pol": "pl",
    "tur": "tr",
    "vie": "vi",
    "tha": "th",
    "ind": "id",
    "hin": "hi",
    "ukr": "uk",
    "swe": "sv",
    "nor": "no",
    "dan": "da",
    "fin": "fi",
    "ces": "cs",
    "cze": "cs",
    "ell": "el",
    "gre": "el",
    "heb": "he",
    "fas": "fa",
    "per": "fa",
}


def get_default_config_dir() -> Path:
    """Return Aegisub's user config directory for the current OS."""
    if os.name == "nt":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        return base / "aegisub" / "config"
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "aegisub" / "config"


def get_default_config_path() -> Path:
    return get_default_config_dir() / CONFIG_FILENAME


def load_json_file(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def normalize_language_code(raw: str | None) -> str | None:
    """Normalize ISO 639-2/B/T or ISO 639-1 language tag to a 2-letter code."""
    if not raw:
        return None
    token = raw.strip().lower().split()[0] if raw.strip() else ""
    if not token:
        return None
    # Handle BCP-47 like "ja-JP" or "en_US"
    base = re.split(r"[-_]", token)[0]
    if base in IGNORED_LANG_TAGS:
        return None
    if base in ISO639_2_TO_1:
        return ISO639_2_TO_1[base]
    if len(base) == 2 and base.isalpha() and base.isascii():
        return base
    return None


def resolve_executable(
    explicit_path: str | None,
    default_name: str,
    extra_dirs: list[Path] | None = None,
) -> str | None:
    """Locate an executable from an explicit path, extra directories, or PATH."""
    exe_names = [default_name]
    if os.name == "nt" and not default_name.lower().endswith(".exe"):
        exe_names.insert(0, f"{default_name}.exe")

    if explicit_path and explicit_path.strip():
        candidate = explicit_path.strip()
        p = Path(candidate).expanduser()
        if p.is_file():
            return str(p)
        found = shutil.which(candidate)
        if found:
            return found

    if extra_dirs:
        for d in extra_dirs:
            for name in exe_names:
                p = d / name
                if p.is_file():
                    return str(p)

    for name in exe_names:
        found = shutil.which(name)
        if found:
            return found

    return None


def resolve_ffprobe(ffmpeg_bin: str) -> str | None:
    """Find ffprobe alongside ffmpeg or on PATH."""
    ffmpeg_path = Path(ffmpeg_bin)
    probe_name = "ffprobe.exe" if ffmpeg_bin.lower().endswith(".exe") or os.name == "nt" else "ffprobe"
    if ffmpeg_path.parent and str(ffmpeg_path.parent) not in ("", "."):
        sibling = ffmpeg_path.parent / probe_name
        if sibling.is_file():
            return str(sibling)
    return shutil.which(probe_name) or shutil.which("ffprobe")


def detect_audio_language(audio_file: str, ffprobe_bin: str | None) -> str | None:
    """Inspect the first audio stream's language tag via ffprobe."""
    if not ffprobe_bin:
        return None
    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream_tags=language",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        audio_file,
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    for line in proc.stdout.splitlines():
        lang = normalize_language_code(line)
        if lang:
            return lang
    return None


def extract_wav_segment(
    ffmpeg_bin: str,
    audio_file: str,
    start_ms: int,
    end_ms: int,
    out_wav: Path,
) -> None:
    """Extract [start_ms, end_ms] as a 16kHz mono 16-bit PCM WAV using ffmpeg."""
    if end_ms <= start_ms:
        raise ValueError(f"Invalid time range: start_ms ({start_ms}) must be < end_ms ({end_ms}).")

    start_sec = max(0.0, start_ms / 1000.0)
    dur_sec = (end_ms - start_ms) / 1000.0

    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{start_sec:.3f}",
        "-i",
        audio_file,
        "-t",
        f"{dur_sec:.3f}",
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(TARGET_SAMPLE_RATE),
        "-c:a",
        "pcm_s16le",
        str(out_wav),
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            check=False,
        )
    except FileNotFoundError as exc:
        raise RuntimeError(
            f"FFmpeg executable not found: {ffmpeg_bin}. Set a valid FFmpeg path or click \"ffmpeg doesn't exist\"."
        ) from exc
    except subprocess.SubprocessError as exc:
        raise RuntimeError(f"FFmpeg execution failed: {exc}") from exc

    if proc.returncode != 0:
        stderr_msg = proc.stderr.strip() or f"exit code {proc.returncode}"
        raise RuntimeError(f"FFmpeg failed extracting audio: {stderr_msg}")
    if not out_wav.is_file() or out_wav.stat().st_size <= 44:
        raise RuntimeError("FFmpeg produced an empty audio file for the selected time range.")


def find_silence_split_sample(
    samples: array.array,
    sample_rate: int,
    start_sample: int,
    target_end_sample: int,
) -> int:
    """Find the lowest-energy 50ms window near target_end_sample.

    Mirrors src/client/audio.ts: searches [target - 12s, target + 8s]
    (clamped to [start + 30s, len(samples)]) in 50ms windows stepped by 25ms.
    """
    total = len(samples)
    min_end = start_sample + int(MIN_CHUNK_SEC * sample_rate)
    search_start = max(min_end, target_end_sample - int(SEARCH_BEFORE_SEC * sample_rate))
    search_end = min(total, target_end_sample + int(SEARCH_AFTER_SEC * sample_rate))

    window_samples = max(1, int((WINDOW_MS / 1000.0) * sample_rate))
    step_samples = max(1, int((STEP_MS / 1000.0) * sample_rate))

    if search_end - search_start <= window_samples:
        return min(total, max(min_end, target_end_sample))

    best_energy = float("inf")
    best_midpoint = min(total, target_end_sample)

    for pos in range(search_start, search_end - window_samples + 1, step_samples):
        window = samples[pos : pos + window_samples]
        energy = sum(v * v for v in window) / window_samples
        if energy < best_energy:
            best_energy = energy
            best_midpoint = pos + window_samples // 2

    return best_midpoint


def _write_pcm16_wav(path: Path, samples: array.array, sample_rate: int) -> None:
    out_samples = array.array("h", samples)
    if sys.byteorder != "little":
        out_samples.byteswap()
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(out_samples.tobytes())


def split_wav_if_needed(wav_path: Path, work_dir: Path) -> list[tuple[Path, float]]:
    """Split a 16kHz mono 16-bit PCM WAV into silence-aligned ~90s chunks if needed.

    Returns a list of (chunk_path, start_offset_sec).
    """
    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        nframes = wf.getnframes()

        if channels != 1 or sampwidth != 2:
            if wav_path.stat().st_size <= MAX_CHUNK_BYTES:
                return [(wav_path, 0.0)]
            raise RuntimeError("Expected 16-bit mono WAV for chunk splitting.")

        duration_sec = nframes / float(sample_rate) if sample_rate > 0 else 0.0
        if duration_sec <= SINGLE_CHUNK_MAX_SEC and wav_path.stat().st_size <= MAX_CHUNK_BYTES:
            return [(wav_path, 0.0)]

        raw_bytes = wf.readframes(nframes)

    samples = array.array("h")
    samples.frombytes(raw_bytes)
    if sys.byteorder != "little":
        samples.byteswap()

    # Ensure each chunk fits comfortably under MAX_CHUNK_BYTES (2 bytes/sample + 44-byte header)
    max_samples_by_bytes = max(1, (MAX_CHUNK_BYTES - 1024) // 2)
    max_single_samples = min(SINGLE_CHUNK_MAX_SEC * sample_rate, max_samples_by_bytes)
    target_chunk_samples = min(CHUNK_DURATION_SEC * sample_rate, max_single_samples)

    chunks: list[tuple[Path, float]] = []
    start_sample = 0
    part = 1
    total_samples = len(samples)

    while start_sample < total_samples:
        remaining = total_samples - start_sample
        if remaining <= max_single_samples:
            end_sample = total_samples
        else:
            target_end = start_sample + target_chunk_samples
            end_sample = find_silence_split_sample(samples, sample_rate, start_sample, target_end)
            if end_sample <= start_sample or (end_sample - start_sample) > max_samples_by_bytes:
                end_sample = min(total_samples, start_sample + target_chunk_samples)

        chunk_path = work_dir / f"chunk_{part:03d}.wav"
        _write_pcm16_wav(chunk_path, samples[start_sample:end_sample], sample_rate)
        chunks.append((chunk_path, start_sample / float(sample_rate)))
        start_sample = end_sample
        part += 1

    return chunks


def build_multipart_body(
    fields: dict[str, str],
    file_field: str,
    filename: str,
    file_bytes: bytes,
    content_type: str = "audio/wav",
) -> tuple[bytes, str]:
    """Build an RFC 7578 multipart/form-data payload using stdlib only."""
    boundary = f"----VoxifyBoundary{uuid.uuid4().hex}"
    parts: list[bytes] = []

    for name, value in fields.items():
        parts.append(f"--{boundary}\r\n".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        parts.append(str(value).encode("utf-8"))
        parts.append(b"\r\n")

    safe_filename = filename.replace('"', "_")
    parts.append(f"--{boundary}\r\n".encode("utf-8"))
    parts.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{safe_filename}"\r\n'.encode(
            "utf-8"
        )
    )
    parts.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
    parts.append(file_bytes)
    parts.append(b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))

    body = b"".join(parts)
    header = f"multipart/form-data; boundary={boundary}"
    return body, header


def post_transcribe(
    api_url: str,
    wav_path: Path,
    task: str = "transcribe",
    language: str | None = None,
    initial_prompt: str = "",
    access_token: str = "",
    timeout: int = 180,
) -> dict:
    """Send a WAV chunk to Voxify's /api/transcribe endpoint."""
    normalized_task = "translate" if str(task).strip().lower() == "translate" else "transcribe"
    fields: dict[str, str] = {
        "task": normalized_task,
        "vad_filter": "true",
    }

    if language and language.strip() and language.strip().lower() != "auto":
        fields["language"] = language.strip().lower()

    prompt = initial_prompt.strip()
    if prompt:
        fields["initial_prompt"] = prompt[:600]

    file_bytes = wav_path.read_bytes()
    body, content_type = build_multipart_body(
        fields=fields,
        file_field="audio",
        filename=wav_path.name,
        file_bytes=file_bytes,
        content_type="audio/wav",
    )

    headers = {
        "Content-Type": content_type,
        "Content-Length": str(len(body)),
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
    }
    token = access_token.strip()
    if token:
        headers["X-Access-Token"] = token

    req = urllib.request.Request(api_url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_get_ssl_context()) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip() else {}
            if not isinstance(data, dict):
                raise RuntimeError("Unexpected non-object JSON response from /api/transcribe.")
            return data
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="replace")
        except OSError:
            pass
        detail = f"HTTP {exc.code}: {exc.reason}"
        if err_body.strip():
            try:
                parsed = json.loads(err_body)
                if isinstance(parsed, dict) and parsed.get("error"):
                    detail = f"HTTP {exc.code}: {parsed['error']}"
                else:
                    detail = f"HTTP {exc.code}: {err_body.strip()[:300]}"
            except json.JSONDecodeError:
                detail = f"HTTP {exc.code}: {err_body.strip()[:300]}"
        raise RuntimeError(f"Worker API error ({detail})") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Failed to reach Worker API at {api_url}: {exc.reason}") from exc


def transcribe_range(
    ffmpeg_bin: str,
    audio_file: str,
    start_ms: int,
    end_ms: int,
    api_url: str,
    task: str = "transcribe",
    language: str | None = None,
    initial_prompt: str = "",
    access_token: str = "",
    timeout: int = 180,
) -> dict:
    """Extract [start_ms, end_ms], split if needed, and transcribe sequentially."""
    with tempfile.TemporaryDirectory(prefix="voxify_aegisub_") as tmp:
        work_dir = Path(tmp)
        full_wav = work_dir / "segment.wav"
        extract_wav_segment(ffmpeg_bin, audio_file, start_ms, end_ms, full_wav)
        chunks = split_wav_if_needed(full_wav, work_dir)

        merged_segments: list[dict] = []
        detected_language: str | None = None

        for chunk_path, offset_sec in chunks:
            resp = post_transcribe(
                api_url=api_url,
                wav_path=chunk_path,
                task=task,
                language=language,
                initial_prompt=initial_prompt,
                access_token=access_token,
                timeout=timeout,
            )
            if not detected_language and resp.get("detectedLanguage"):
                detected_language = str(resp["detectedLanguage"])

            raw_segments = resp.get("segments")
            if isinstance(raw_segments, list) and raw_segments:
                for seg in raw_segments:
                    if not isinstance(seg, dict):
                        continue
                    text = str(seg.get("text", "")).strip()
                    if not text:
                        continue
                    seg_start = max(0.0, float(seg.get("start", 0.0))) + offset_sec
                    seg_end = max(seg_start, float(seg.get("end", seg_start - offset_sec)) + offset_sec)
                    merged_segments.append(
                        {
                            "start": seg_start,
                            "end": seg_end,
                            "text": text,
                        }
                    )
            else:
                text = str(resp.get("text", "")).strip()
                if text:
                    dur_sec = max(0.0, (end_ms - start_ms) / 1000.0)
                    merged_segments.append(
                        {
                            "start": offset_sec,
                            "end": max(offset_sec, dur_sec),
                            "text": text,
                        }
                    )

        full_text = " ".join(s["text"] for s in merged_segments).strip()
        return {
            "segments": merged_segments,
            "text": full_text,
            "detected_language": detected_language,
        }


def run_job(job: dict) -> dict:
    """Execute an Aegisub transcription job in 'per_line' or 'span' mode."""
    audio_file = str(job.get("audio_file", "")).strip()
    if not audio_file:
        raise ValueError("Missing 'audio_file' in job payload.")
    if not Path(audio_file).is_file():
        raise FileNotFoundError(f"Audio file does not exist: {audio_file}")

    api_url = str(job.get("api_url", DEFAULT_API_URL)).strip() or DEFAULT_API_URL
    task = "translate" if str(job.get("task", "transcribe")).strip().lower() == "translate" else "transcribe"
    mode = str(job.get("mode", "per_line")).strip().lower()
    if mode not in ("per_line", "span"):
        raise ValueError(f"Unsupported mode: {mode}")

    raw_language = str(job.get("language", "auto")).strip().lower()
    initial_prompt = str(job.get("initial_prompt", ""))
    access_token = str(job.get("access_token", ""))
    explicit_ffmpeg = str(job.get("ffmpeg_path", "")).strip()
    lines = job.get("lines")
    if not isinstance(lines, list) or len(lines) == 0:
        raise ValueError("Job payload contains no dialogue lines to transcribe.")

    extra_dirs = [get_default_config_dir() / "bin"]
    ffmpeg_bin = resolve_executable(explicit_ffmpeg, "ffmpeg", extra_dirs=extra_dirs)
    if not ffmpeg_bin:
        raise RuntimeError(
            "FFmpeg executable not found. Specify its path in the dialog or click \"ffmpeg doesn't exist\" to download it."
        )

    effective_language: str | None
    detected_language: str | None = None
    if raw_language in ("", "auto", "auto-detect"):
        ffprobe_bin = resolve_ffprobe(ffmpeg_bin)
        detected_language = detect_audio_language(audio_file, ffprobe_bin)
        effective_language = detected_language
    else:
        effective_language = normalize_language_code(raw_language) or raw_language

    if mode == "per_line":
        items: list[dict] = []
        for entry in lines:
            if not isinstance(entry, dict):
                continue
            source_index = int(entry["index"])
            start_ms = int(entry["start_ms"])
            end_ms = int(entry["end_ms"])
            if end_ms <= start_ms:
                continue
            result = transcribe_range(
                ffmpeg_bin=ffmpeg_bin,
                audio_file=audio_file,
                start_ms=start_ms,
                end_ms=end_ms,
                api_url=api_url,
                task=task,
                language=effective_language,
                initial_prompt=initial_prompt,
                access_token=access_token,
            )
            if not detected_language and result.get("detected_language"):
                detected_language = result["detected_language"]
            text = result["text"].strip()
            if text:
                items.append(
                    {
                        "source_index": source_index,
                        "start_ms": start_ms,
                        "end_ms": end_ms,
                        "text": text,
                    }
                )
        return {
            "ok": True,
            "mode": "per_line",
            "detected_language": detected_language,
            "items": items,
        }

    # span mode
    valid_ranges = [
        (int(entry["start_ms"]), int(entry["end_ms"]))
        for entry in lines
        if isinstance(entry, dict) and int(entry["end_ms"]) > int(entry["start_ms"])
    ]
    if not valid_ranges:
        raise ValueError("Selected lines have zero or negative duration.")

    min_start = min(s for s, _ in valid_ranges)
    max_end = max(e for _, e in valid_ranges)
    result = transcribe_range(
        ffmpeg_bin=ffmpeg_bin,
        audio_file=audio_file,
        start_ms=min_start,
        end_ms=max_end,
        api_url=api_url,
        task=task,
        language=effective_language,
        initial_prompt=initial_prompt,
        access_token=access_token,
    )
    if not detected_language and result.get("detected_language"):
        detected_language = result["detected_language"]

    span_segments: list[dict] = []
    for seg in result["segments"]:
        text = str(seg.get("text", "")).strip()
        if not text:
            continue
        seg_start_ms = min_start + int(round(float(seg["start"]) * 1000.0))
        seg_end_ms = min_start + int(round(float(seg["end"]) * 1000.0))
        span_segments.append(
            {
                "start_ms": seg_start_ms,
                "end_ms": max(seg_start_ms, seg_end_ms),
                "text": text,
            }
        )

    return {
        "ok": True,
        "mode": "span",
        "detected_language": detected_language,
        "span_start_ms": min_start,
        "segments": span_segments,
    }


def _http_get_json(url: str, timeout: int = 30) -> dict:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/vnd.github+json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout, context=_get_ssl_context()) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _download_file(url: str, dest: Path, timeout: int = 300) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    dest.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(req, timeout=timeout, context=_get_ssl_context()) as resp, dest.open("wb") as out:
        shutil.copyfileobj(resp, out)


def select_windows_ffmpeg_asset(release_json: dict, arch: str = "x86_64") -> tuple[str, str]:
    """Select the matching FFmpeg .7z asset from shinchiro/mpv-winbuild-cmake."""
    assets = release_json.get("assets") or []
    prefix = f"ffmpeg-{arch}-"
    exact_matches: list[tuple[str, str]] = []
    fallback_matches: list[tuple[str, str]] = []

    for asset in assets:
        name = str(asset.get("name", ""))
        url = str(asset.get("browser_download_url", ""))
        if not name or not url or not name.endswith(".7z"):
            continue
        if arch == "x86_64" and name.startswith("ffmpeg-x86_64-v3-"):
            fallback_matches.append((name, url))
        elif name.startswith(prefix):
            exact_matches.append((name, url))

    if exact_matches:
        return exact_matches[0]
    if fallback_matches:
        return fallback_matches[0]
    raise RuntimeError(f"No FFmpeg .7z asset found for Windows arch '{arch}'.")


def select_linux_ffmpeg_asset(release_json: dict, arch: str = "linux64") -> tuple[str, str]:
    """Select the matching static GPL .tar.xz asset from BtbN/FFmpeg-Builds."""
    assets = release_json.get("assets") or []
    target_name = f"ffmpeg-master-latest-{arch}-gpl.tar.xz"
    for asset in assets:
        name = str(asset.get("name", ""))
        url = str(asset.get("browser_download_url", ""))
        if name == target_name and url:
            return name, url

    pattern = f"{arch}-gpl.tar.xz"
    for asset in assets:
        name = str(asset.get("name", ""))
        url = str(asset.get("browser_download_url", ""))
        if pattern in name and "shared" not in name and url:
            return name, url

    raise RuntimeError(f"No FFmpeg static archive found for Linux arch '{arch}'.")


def _find_or_fetch_7z(dest_dir: Path) -> str:
    found = shutil.which("7z.exe") or shutil.which("7z")
    if found:
        return found
    for candidate in (
        Path(r"C:\Program Files\7-Zip\7z.exe"),
        Path(r"C:\Program Files (x86)\7-Zip\7z.exe"),
    ):
        if candidate.is_file():
            return str(candidate)

    fallback_7z = dest_dir / "7z" / "7zr.exe"
    if not fallback_7z.is_file():
        _download_file(SEVEN_ZIP_URL, fallback_7z, timeout=60)
    return str(fallback_7z)


def _download_ffmpeg_windows(dest_dir: Path) -> tuple[Path, Path | None]:
    machine = platform.machine().lower()
    arch = "x86_64" if machine in ("amd64", "x86_64", "arm64") else "i686"
    release = _http_get_json(MPV_WINBUILD_API)
    asset_name, download_url = select_windows_ffmpeg_asset(release, arch=arch)

    archive_path = dest_dir / asset_name
    try:
        _download_file(download_url, archive_path)
        seven_z = _find_or_fetch_7z(dest_dir)
        proc = subprocess.run(
            [
                seven_z,
                "e",
                "-y",
                str(archive_path),
                f"-o{dest_dir}",
                "ffmpeg.exe",
                "ffprobe.exe",
                "-r",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"7-Zip extraction failed: {proc.stderr.strip() or proc.stdout.strip()}")
    finally:
        try:
            if archive_path.exists():
                archive_path.unlink()
        except OSError:
            pass

    ffmpeg_path = dest_dir / "ffmpeg.exe"
    if not ffmpeg_path.is_file():
        raise RuntimeError("Extraction finished but ffmpeg.exe was not found.")
    ffprobe_path = dest_dir / "ffprobe.exe"
    return ffmpeg_path, ffprobe_path if ffprobe_path.is_file() else None


def _download_ffmpeg_linux(dest_dir: Path) -> tuple[Path, Path | None]:
    machine = platform.machine().lower()
    arch = "linuxarm64" if machine in ("aarch64", "arm64") else "linux64"
    release = _http_get_json(BTBN_FFMPEG_API)
    asset_name, download_url = select_linux_ffmpeg_asset(release, arch=arch)

    archive_path = dest_dir / asset_name
    ffmpeg_path = dest_dir / "ffmpeg"
    ffprobe_path = dest_dir / "ffprobe"
    try:
        _download_file(download_url, archive_path)
        with tarfile.open(archive_path, mode="r:xz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                if member.name.endswith("/bin/ffmpeg"):
                    with tf.extractfile(member) as src, ffmpeg_path.open("wb") as dst:
                        assert src is not None
                        shutil.copyfileobj(src, dst)
                    os.chmod(ffmpeg_path, 0o755)
                elif member.name.endswith("/bin/ffprobe"):
                    with tf.extractfile(member) as src, ffprobe_path.open("wb") as dst:
                        assert src is not None
                        shutil.copyfileobj(src, dst)
                    os.chmod(ffprobe_path, 0o755)
    finally:
        try:
            if archive_path.exists():
                archive_path.unlink()
        except OSError:
            pass

    if not ffmpeg_path.is_file():
        raise RuntimeError("Extraction finished but ffmpeg binary was not found.")
    return ffmpeg_path, ffprobe_path if ffprobe_path.is_file() else None


def _download_ffmpeg_macos(dest_dir: Path) -> tuple[Path, Path | None]:
    ffmpeg_path = dest_dir / "ffmpeg"
    ffprobe_path = dest_dir / "ffprobe"
    ffmpeg_zip = dest_dir / "ffmpeg.zip"
    ffprobe_zip = dest_dir / "ffprobe.zip"

    try:
        _download_file(EVERMEET_FFMPEG_URL, ffmpeg_zip)
        with zipfile.ZipFile(ffmpeg_zip, "r") as zf:
            with zf.open("ffmpeg") as src, ffmpeg_path.open("wb") as dst:
                shutil.copyfileobj(src, dst)
        os.chmod(ffmpeg_path, 0o755)
    finally:
        try:
            if ffmpeg_zip.exists():
                ffmpeg_zip.unlink()
        except OSError:
            pass

    found_probe: Path | None = None
    try:
        _download_file(EVERMEET_FFPROBE_URL, ffprobe_zip)
        with zipfile.ZipFile(ffprobe_zip, "r") as zf:
            with zf.open("ffprobe") as src, ffprobe_path.open("wb") as dst:
                shutil.copyfileobj(src, dst)
        os.chmod(ffprobe_path, 0o755)
        found_probe = ffprobe_path
    except Exception:
        found_probe = None
    finally:
        try:
            if ffprobe_zip.exists():
                ffprobe_zip.unlink()
        except OSError:
            pass

    if not ffmpeg_path.is_file():
        raise RuntimeError(
            "Could not download FFmpeg for macOS. You can install it via Homebrew: brew install ffmpeg"
        )
    return ffmpeg_path, found_probe


def download_ffmpeg(dest_dir: Path | None = None, config_path: Path | None = None) -> dict:
    """Download FFmpeg + FFprobe into dest_dir and update voxify_workers.json if given."""
    target_dir = dest_dir or (get_default_config_dir() / "bin")
    target_dir.mkdir(parents=True, exist_ok=True)

    if sys.platform.startswith("win"):
        ffmpeg_path, ffprobe_path = _download_ffmpeg_windows(target_dir)
    elif sys.platform.startswith("linux"):
        ffmpeg_path, ffprobe_path = _download_ffmpeg_linux(target_dir)
    elif sys.platform == "darwin":
        ffmpeg_path, ffprobe_path = _download_ffmpeg_macos(target_dir)
    else:
        raise RuntimeError(f"Unsupported platform for automatic FFmpeg download: {sys.platform}")

    if config_path is not None:
        cfg = load_json_file(config_path)
        voxify_cfg = cfg.get("voxify")
        if not isinstance(voxify_cfg, dict):
            voxify_cfg = {}
        voxify_cfg["ffmpeg_path"] = str(ffmpeg_path)
        cfg["voxify"] = voxify_cfg
        save_json_atomic(config_path, cfg)

    return {
        "ok": True,
        "ffmpeg_path": str(ffmpeg_path),
        "ffprobe_path": str(ffprobe_path) if ffprobe_path else None,
    }


def _write_result(result: dict, out_path: str | None) -> None:
    if out_path:
        save_json_atomic(Path(out_path), result)
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Voxify CLI helper for Aegisub Automation.")
    parser.add_argument("--job", help="Path to JSON job file generated by voxify.lua.")
    parser.add_argument("--out", help="Path to write JSON output result.")
    parser.add_argument(
        "--download-ffmpeg",
        action="store_true",
        help="Download FFmpeg into the Aegisub config bin/ directory.",
    )
    parser.add_argument("--dest-dir", help="Custom destination directory for --download-ffmpeg.")
    parser.add_argument("--config", help="Path to voxify_workers.json to update after downloading FFmpeg.")

    # Standalone CLI mode options
    parser.add_argument("--audio", help="Path to audio or video file.")
    parser.add_argument("--start-ms", type=int, default=0, help="Start timestamp in milliseconds.")
    parser.add_argument("--end-ms", type=int, help="End timestamp in milliseconds.")
    parser.add_argument("--api-url", default=DEFAULT_API_URL, help="Voxify /api/transcribe URL.")
    parser.add_argument(
        "--task",
        choices=["transcribe", "translate"],
        default="transcribe",
        help="Whisper task mode.",
    )
    parser.add_argument("--language", default="auto", help="ISO language code or 'auto'.")
    parser.add_argument("--initial-prompt", default="", help="Optional context/character names prompt.")
    parser.add_argument("--access-token", default="", help="Optional Worker X-Access-Token.")
    parser.add_argument("--ffmpeg", default="", help="Explicit path to ffmpeg executable.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.download_ffmpeg:
            dest = Path(args.dest_dir).expanduser() if args.dest_dir else None
            cfg_path = Path(args.config).expanduser() if args.config else get_default_config_path()
            result = download_ffmpeg(dest_dir=dest, config_path=cfg_path)
            _write_result(result, args.out)
            return 0

        if args.job:
            job_path = Path(args.job).expanduser()
            with job_path.open("r", encoding="utf-8") as f:
                job = json.load(f)
            result = run_job(job)
            _write_result(result, args.out)
            return 0

        if args.audio:
            if args.end_ms is None:
                raise ValueError("--end-ms is required when using --audio standalone mode.")
            job = {
                "mode": "span",
                "audio_file": args.audio,
                "api_url": args.api_url,
                "task": args.task,
                "language": args.language,
                "initial_prompt": args.initial_prompt,
                "access_token": args.access_token,
                "ffmpeg_path": args.ffmpeg,
                "lines": [{"index": 1, "start_ms": args.start_ms, "end_ms": args.end_ms}],
            }
            result = run_job(job)
            _write_result(result, args.out)
            return 0

        parser.print_help()
        return 1
    except Exception as exc:
        _write_result({"ok": False, "error": str(exc)}, args.out)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
