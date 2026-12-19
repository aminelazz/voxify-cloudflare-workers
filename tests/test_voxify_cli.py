"""Unit tests for aegisub/voxify_cli.py (stdlib unittest)."""

from __future__ import annotations

import array
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import math
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock
import wave

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "aegisub"))

import voxify_cli  # noqa: E402


def _make_wav(path: Path, samples: list[int], sample_rate: int = 16000) -> None:
    arr = array.array("h", samples)
    if sys.byteorder != "little":
        arr.byteswap()
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(arr.tobytes())


class TestLanguageNormalization(unittest.TestCase):
    def test_iso639_2_and_bcp47_codes(self) -> None:
        self.assertEqual(voxify_cli.normalize_language_code("jpn"), "ja")
        self.assertEqual(voxify_cli.normalize_language_code("JPN"), "ja")
        self.assertEqual(voxify_cli.normalize_language_code("fre"), "fr")
        self.assertEqual(voxify_cli.normalize_language_code("fra"), "fr")
        self.assertEqual(voxify_cli.normalize_language_code("eng"), "en")
        self.assertEqual(voxify_cli.normalize_language_code("ara"), "ar")
        self.assertEqual(voxify_cli.normalize_language_code("zho"), "zh")
        self.assertEqual(voxify_cli.normalize_language_code("chi"), "zh")
        self.assertEqual(voxify_cli.normalize_language_code("ja-JP"), "ja")
        self.assertEqual(voxify_cli.normalize_language_code("en_US"), "en")
        self.assertEqual(voxify_cli.normalize_language_code("ko"), "ko")

    def test_ignored_tags(self) -> None:
        self.assertIsNone(voxify_cli.normalize_language_code("und"))
        self.assertIsNone(voxify_cli.normalize_language_code("zxx"))
        self.assertIsNone(voxify_cli.normalize_language_code("mul"))
        self.assertIsNone(voxify_cli.normalize_language_code(""))
        self.assertIsNone(voxify_cli.normalize_language_code(None))


class TestSilenceSplitting(unittest.TestCase):
    def test_find_silence_split_sample_picks_quiet_pause(self) -> None:
        sr = 1000
        samples = array.array(
            "h",
            [int(18000 * math.sin(i * 0.25)) for i in range(120 * sr)],
        )
        # Insert a 400ms quiet pause at 86.0s - 86.4s
        for i in range(86_000, 86_400):
            samples[i] = 0

        split = voxify_cli.find_silence_split_sample(samples, sr, 0, 90_000)
        self.assertGreaterEqual(split, 86_000)
        self.assertLessEqual(split, 86_400)

    def test_split_wav_if_needed_short_and_long(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)

            short_wav = tmp_dir / "short.wav"
            _make_wav(short_wav, [0] * 16000, sample_rate=16000)
            short_chunks = voxify_cli.split_wav_if_needed(short_wav, tmp_dir)
            self.assertEqual(len(short_chunks), 1)
            self.assertEqual(short_chunks[0], (short_wav, 0.0))

            # Long clip (150s at 1kHz -> 150s > 120s threshold)
            long_sr = 1000
            long_samples = [int(12000 * math.sin(i * 0.3)) for i in range(150 * long_sr)]
            for i in range(87_000, 87_500):
                long_samples[i] = 0
            long_wav = tmp_dir / "long.wav"
            _make_wav(long_wav, long_samples, sample_rate=long_sr)

            chunks = voxify_cli.split_wav_if_needed(long_wav, tmp_dir)
            self.assertEqual(len(chunks), 2)
            self.assertEqual(chunks[0][1], 0.0)
            self.assertGreaterEqual(chunks[1][1], 87.0)
            self.assertLessEqual(chunks[1][1], 87.5)
            for chunk_path, _ in chunks:
                self.assertTrue(chunk_path.is_file())


class TestMultipartAndJobs(unittest.TestCase):
    def setUp(self) -> None:
        self.received_requests: list[dict] = []
        self.response_status = 200
        self.response_payload: dict = {}
        parent = self

        class MockTranscribeHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                parent.received_requests.append(
                    {
                        "path": self.path,
                        "content_type": self.headers.get("Content-Type", ""),
                        "access_token": self.headers.get("X-Access-Token", ""),
                        "body": body,
                    }
                )
                self.send_response(parent.response_status)
                self.send_header("Content-Type", "application/json")
                encoded = json.dumps(parent.response_payload, ensure_ascii=False).encode("utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                pass

        self.server = HTTPServer(("127.0.0.1", 0), MockTranscribeHandler)
        port = self.server.server_address[1]
        self.api_url = f"http://127.0.0.1:{port}/api/transcribe"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_post_transcribe_sends_expected_multipart_fields(self) -> None:
        self.response_payload = {
            "text": "こんにちは",
            "segments": [{"start": 0.1, "end": 1.2, "text": "こんにちは"}],
            "detectedLanguage": "ja",
        }
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "clip.wav"
            _make_wav(wav_path, [100, -100] * 100)

            res = voxify_cli.post_transcribe(
                api_url=self.api_url,
                wav_path=wav_path,
                task="translate",
                language="ja",
                initial_prompt="Frieren, Fern",
                access_token="my-secret",
            )
            self.assertEqual(res["text"], "こんにちは")

        self.assertEqual(len(self.received_requests), 1)
        req = self.received_requests[0]
        self.assertEqual(req["path"], "/api/transcribe")
        self.assertIn("multipart/form-data; boundary=", req["content_type"])
        self.assertEqual(req["access_token"], "my-secret")
        body_text = req["body"].decode("latin1")
        self.assertIn('name="task"\r\n\r\ntranslate', body_text)
        self.assertIn('name="vad_filter"\r\n\r\ntrue', body_text)
        self.assertIn('name="language"\r\n\r\nja', body_text)
        self.assertIn('name="initial_prompt"\r\n\r\nFrieren, Fern', body_text)
        self.assertIn('name="audio"; filename="clip.wav"', body_text)

    def test_post_transcribe_surfaces_http_error_message(self) -> None:
        self.response_status = 401
        self.response_payload = {"error": "Invalid or missing access passphrase."}
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "clip.wav"
            _make_wav(wav_path, [0] * 200)
            with self.assertRaises(RuntimeError) as ctx:
                voxify_cli.post_transcribe(self.api_url, wav_path)
            self.assertIn("401", str(ctx.exception))
            self.assertIn("Invalid or missing access passphrase.", str(ctx.exception))

    def test_run_job_per_line_and_span_modes(self) -> None:
        def fake_extract(_ffmpeg: str, _audio: str, start_ms: int, end_ms: int, out_wav: Path) -> None:
            dur_samples = max(160, int(((end_ms - start_ms) / 1000.0) * 16000))
            _make_wav(out_wav, [0] * min(dur_samples, 32000), sample_rate=16000)

        with tempfile.TemporaryDirectory() as tmp:
            dummy_audio = Path(tmp) / "ep01.mkv"
            dummy_audio.write_bytes(b"fake")

            self.response_payload = {
                "text": "セリフ",
                "segments": [{"start": 0.25, "end": 1.5, "text": "セリフ"}],
                "detectedLanguage": "ja",
            }

            with (
                mock.patch.object(voxify_cli, "resolve_executable", return_value="/usr/bin/ffmpeg"),
                mock.patch.object(voxify_cli, "resolve_ffprobe", return_value="/usr/bin/ffprobe"),
                mock.patch.object(voxify_cli, "detect_audio_language", return_value="ja"),
                mock.patch.object(voxify_cli, "extract_wav_segment", side_effect=fake_extract),
            ):
                per_line = voxify_cli.run_job(
                    {
                        "mode": "per_line",
                        "task": "transcribe",
                        "language": "auto",
                        "api_url": self.api_url,
                        "audio_file": str(dummy_audio),
                        "lines": [
                            {"index": 10, "start_ms": 1000, "end_ms": 3000},
                            {"index": 11, "start_ms": 4000, "end_ms": 6000},
                        ],
                    }
                )
                self.assertTrue(per_line["ok"])
                self.assertEqual(per_line["mode"], "per_line")
                self.assertEqual(per_line["detected_language"], "ja")
                self.assertEqual(len(per_line["items"]), 2)
                self.assertEqual(per_line["items"][0]["source_index"], 10)
                self.assertEqual(per_line["items"][1]["source_index"], 11)
                self.assertEqual(per_line["items"][0]["text"], "セリフ")

                self.received_requests.clear()
                span = voxify_cli.run_job(
                    {
                        "mode": "span",
                        "task": "transcribe",
                        "language": "auto",
                        "api_url": self.api_url,
                        "audio_file": str(dummy_audio),
                        "lines": [
                            {"index": 10, "start_ms": 10000, "end_ms": 12000},
                            {"index": 11, "start_ms": 13000, "end_ms": 15000},
                        ],
                    }
                )
                self.assertTrue(span["ok"])
                self.assertEqual(span["mode"], "span")
                self.assertEqual(span["span_start_ms"], 10000)
                self.assertEqual(
                    span["segments"],
                    [{"start_ms": 10250, "end_ms": 11500, "text": "セリフ"}],
                )
                # Language detected from ffprobe should be forwarded as 'ja'
                self.assertIn(
                    'name="language"\r\n\r\nja',
                    self.received_requests[0]["body"].decode("latin1"),
                )


class TestFfmpegDownloadHelpers(unittest.TestCase):
    def test_select_windows_ffmpeg_asset(self) -> None:
        release = {
            "assets": [
                {"name": "mpv-x86_64-20261201.7z", "browser_download_url": "https://ex/mpv.7z"},
                {"name": "ffmpeg-x86_64-v3-20261201.7z", "browser_download_url": "https://ex/v3.7z"},
                {"name": "ffmpeg-x86_64-20261201.7z", "browser_download_url": "https://ex/x64.7z"},
                {"name": "ffmpeg-i686-20261201.7z", "browser_download_url": "https://ex/i686.7z"},
            ]
        }
        name, url = voxify_cli.select_windows_ffmpeg_asset(release, arch="x86_64")
        self.assertEqual(name, "ffmpeg-x86_64-20261201.7z")
        self.assertEqual(url, "https://ex/x64.7z")

        name32, url32 = voxify_cli.select_windows_ffmpeg_asset(release, arch="i686")
        self.assertEqual(name32, "ffmpeg-i686-20261201.7z")
        self.assertEqual(url32, "https://ex/i686.7z")

    def test_select_linux_ffmpeg_asset(self) -> None:
        release = {
            "assets": [
                {
                    "name": "ffmpeg-master-latest-linux64-gpl-shared.tar.xz",
                    "browser_download_url": "https://ex/shared.tar.xz",
                },
                {
                    "name": "ffmpeg-master-latest-linux64-gpl.tar.xz",
                    "browser_download_url": "https://ex/static.tar.xz",
                },
                {
                    "name": "ffmpeg-master-latest-linuxarm64-gpl.tar.xz",
                    "browser_download_url": "https://ex/arm64.tar.xz",
                },
            ]
        }
        name, url = voxify_cli.select_linux_ffmpeg_asset(release, arch="linux64")
        self.assertEqual(name, "ffmpeg-master-latest-linux64-gpl.tar.xz")
        self.assertEqual(url, "https://ex/static.tar.xz")

    def test_download_ffmpeg_updates_voxify_key_and_preserves_other_keys(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "voxify_workers.json"
            cfg_path.write_text(
                json.dumps({"other_setting": 123, "voxify": {"api_url": "https://vox.example/api/transcribe"}}),
                encoding="utf-8",
            )
            fake_bin = Path(tmp) / "bin" / "ffmpeg"
            with mock.patch.object(
                voxify_cli,
                "_download_ffmpeg_linux",
                return_value=(fake_bin, Path(tmp) / "bin" / "ffprobe"),
            ):
                with mock.patch.object(sys, "platform", "linux"):
                    res = voxify_cli.download_ffmpeg(dest_dir=Path(tmp) / "bin", config_path=cfg_path)

            self.assertTrue(res["ok"])
            self.assertEqual(res["ffmpeg_path"], str(fake_bin))
            updated = json.loads(cfg_path.read_text(encoding="utf-8"))
            self.assertEqual(updated["other_setting"], 123)
            self.assertEqual(updated["voxify"]["api_url"], "https://vox.example/api/transcribe")
            self.assertEqual(updated["voxify"]["ffmpeg_path"], str(fake_bin))


if __name__ == "__main__":
    unittest.main()
