"""Fresh per-run synthetic media fixture generator using ffmpeg and PIL.

Never reuses static/old MP4 files: every call synthesizes fresh video/audio
streams inside the caller's temporary directory and returns measured metadata.
"""
from __future__ import annotations

import hashlib
import json
import os
import pathlib
import subprocess
import tempfile
import uuid
from typing import Any

from PIL import Image


def sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1048576), b""):
            h.update(chunk)
    return h.hexdigest()


def probe_media(path: pathlib.Path) -> dict[str, Any]:
    raw = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate",
            "-of",
            "json",
            str(path),
        ],
        timeout=30,
        text=True,
    )
    info = json.loads(raw)
    streams = info.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    return {
        "duration_seconds": float(info["format"]["duration"]),
        "bytes": path.stat().st_size,
        "sha256": sha256_file(path),
        "video": video,
        "audio": audio,
    }


def _make_base_segment(
    seg_path: pathlib.Path,
    seconds: int = 30,
    width: int = 1920,
    height: int = 1080,
    fps: int = 30,
    freq: int = 440,
    silent: bool = False,
) -> None:
    audio_src = (
        f"anullsrc=channel_layout=stereo:sample_rate=44100"
        if silent
        else f"sine=frequency={freq}:sample_rate=44100"
    )
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size={width}x{height}:rate={fps}",
        "-f",
        "lavfi",
        "-i",
        audio_src,
        "-t",
        str(seconds),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "46",
        "-pix_fmt",
        "yuv420p",
        "-g",
        str(fps),
        "-c:a",
        "aac",
        "-b:a",
        "32k",
        "-ar",
        "44100",
        "-metadata",
        f"comment=htg-e2e-{uuid.uuid4()}",
        str(seg_path),
        "-y",
    ]
    subprocess.run(cmd, check=True, capture_output=True, timeout=60)


def _concat_segment(seg_path: pathlib.Path, repeats: int, out_path: pathlib.Path) -> None:
    with tempfile.TemporaryDirectory(dir=out_path.parent, prefix=".concat-") as td:
        list_file = pathlib.Path(td) / "list.txt"
        list_file.write_text(f"file '{seg_path.resolve()}'\n" * repeats, encoding="utf-8")
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(list_file),
                "-c",
                "copy",
                "-metadata",
                f"comment=htg-e2e-{uuid.uuid4()}",
                str(out_path),
                "-y",
            ],
            check=True,
            capture_output=True,
            timeout=60,
        )
    os.chmod(out_path, 0o600)


_WEBM_ENCODERS_CACHE: tuple[str, str] | None = None


def _detect_webm_encoders() -> tuple[str, str]:
    """Detect available ffmpeg WebM video/audio encoder pair."""
    global _WEBM_ENCODERS_CACHE
    if _WEBM_ENCODERS_CACHE is not None:
        return _WEBM_ENCODERS_CACHE
    out = subprocess.check_output(["ffmpeg", "-encoders", "-v", "error"], text=True, timeout=15)
    encoders: set[str] = set()
    for line in out.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and len(parts[0]) == 6:
            encoders.add(parts[1])
    video_enc = "libvpx" if "libvpx" in encoders else ("libvpx-vp9" if "libvpx-vp9" in encoders else "")
    audio_enc = "libopus" if "libopus" in encoders else ("libvorbis" if "libvorbis" in encoders else "")
    if not video_enc or not audio_enc:
        raise RuntimeError(f"No working WebM encoder pair found (video={video_enc!r}, audio={audio_enc!r})")
    _WEBM_ENCODERS_CACHE = (video_enc, audio_enc)
    return _WEBM_ENCODERS_CACHE


class MediaFactory:
    """Synthesizes fresh H.264/AAC MP4s, WebMs, WAVs, and 1280x720 JPEGs in a temp root."""

    def __init__(self, work_dir: pathlib.Path) -> None:
        self.work_dir = work_dir
        self.work_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    def create_source_mp4(
        self,
        name: str,
        duration_seconds: int = 750,
        freq: int = 440,
        width: int = 1920,
        height: int = 1080,
    ) -> dict[str, Any]:
        """Generate a fresh source MP4 (multiple of 30s for fast stream-copy concat)."""
        out_path = self.work_dir / name
        seg_len = 30 if duration_seconds >= 30 and duration_seconds % 30 == 0 else duration_seconds
        repeats = max(1, duration_seconds // seg_len)
        with tempfile.TemporaryDirectory(dir=self.work_dir, prefix=".seg-") as td:
            seg = pathlib.Path(td) / "base.mp4"
            _make_base_segment(seg, seconds=seg_len, width=width, height=height, fps=30, freq=freq)
            if repeats == 1:
                seg.replace(out_path)
                os.chmod(out_path, 0o600)
            else:
                _concat_segment(seg, repeats, out_path)
        meta = probe_media(out_path)
        meta["path"] = out_path
        return meta

    def create_source_webm(self, name: str, duration_seconds: int = 10, freq: int = 480) -> dict[str, Any]:
        """Generate a short fresh WebM clip using detected VP8/VP9 + Opus/Vorbis encoders."""
        out_path = self.work_dir / name
        video_enc, audio_enc = _detect_webm_encoders()
        sample_rate = 48000 if audio_enc == "libopus" else 44100
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=1280x720:rate=30",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency={freq}:sample_rate={sample_rate}",
                "-t",
                str(duration_seconds),
                "-c:v",
                video_enc,
                "-deadline",
                "realtime",
                "-cpu-used",
                "8",
                "-c:a",
                audio_enc,
                "-metadata",
                f"comment=htg-e2e-{uuid.uuid4()}",
                str(out_path),
                "-y",
            ],
            check=True,
            capture_output=True,
            timeout=60,
        )
        os.chmod(out_path, 0o600)
        meta = probe_media(out_path)
        meta["path"] = out_path
        return meta

    def create_rendered_mp4_from_opener(
        self,
        opener_source: pathlib.Path,
        out_path: pathlib.Path,
        total_seconds: int = 1260,
        width: int = 1920,
        height: int = 1080,
        silent: bool = False,
        freq: int = 440,
    ) -> dict[str, Any]:
        """Create a fresh 1920x1080 30fps H.264/AAC rendered MP4 whose first 30s matches opener_source."""
        out_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        seg_len = 30
        repeats = max(1, total_seconds // seg_len)
        with tempfile.TemporaryDirectory(dir=out_path.parent, prefix=".render-") as td:
            seg0 = pathlib.Path(td) / "seg0.mp4"
            if width == 1920 and height == 1080 and not silent and opener_source.is_file():
                # Take first 30s from opener_source so dhash at anchor matches thumbnail cleanly
                subprocess.run(
                    [
                        "ffmpeg",
                        "-v",
                        "error",
                        "-i",
                        str(opener_source),
                        "-t",
                        str(seg_len),
                        "-c",
                        "copy",
                        str(seg0),
                        "-y",
                    ],
                    check=True,
                    capture_output=True,
                    timeout=60,
                )
            else:
                _make_base_segment(
                    seg0, seconds=seg_len, width=width, height=height, fps=30, freq=freq, silent=silent
                )
            _concat_segment(seg0, repeats, out_path)
        meta = probe_media(out_path)
        meta["path"] = out_path
        return meta

    def create_thumbnail_jpg(
        self, source_video: pathlib.Path, anchor_seconds: float, out_path: pathlib.Path
    ) -> dict[str, Any]:
        """Extract frame at anchor_seconds and save 1280x720 RGB JPEG via PIL."""
        out_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.TemporaryDirectory(dir=out_path.parent, prefix=".thumb-") as td:
            raw_frame = pathlib.Path(td) / "raw.jpg"
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-ss",
                    f"{anchor_seconds:.3f}",
                    "-i",
                    str(source_video),
                    "-frames:v",
                    "1",
                    "-q:v",
                    "2",
                    str(raw_frame),
                    "-y",
                ],
                check=True,
                capture_output=True,
                timeout=30,
            )
            with Image.open(raw_frame) as im:
                im = im.convert("RGB").resize((1280, 720))
                im.save(out_path, "JPEG", quality=92)
        os.chmod(out_path, 0o600)
        return {"path": out_path, "sha256": sha256_file(out_path), "bytes": out_path.stat().st_size}

    def create_voice_wav(self, out_path: pathlib.Path, duration_seconds: int = 3) -> dict[str, Any]:
        out_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=320:sample_rate=24000",
                "-t",
                str(duration_seconds),
                "-c:a",
                "pcm_s16le",
                str(out_path),
                "-y",
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
        os.chmod(out_path, 0o600)
        return {"path": out_path, "sha256": sha256_file(out_path), "bytes": out_path.stat().st_size}


def tamper_file_byte(path: pathlib.Path) -> None:
    """Flip one byte near the middle of a media file to simulate corruption/tampering."""
    data = bytearray(path.read_bytes())
    idx = len(data) // 2
    data[idx] ^= 0xFF
    path.write_bytes(bytes(data))
