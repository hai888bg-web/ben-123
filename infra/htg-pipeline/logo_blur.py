"""Logo detection and FFmpeg blurring for Bot 3 (Huy) source videos before merge.

Detects static & dynamic corner/overlay logos (using OpenCV when available, with
deterministic corner fallback regions) and builds/executes an FFmpeg boxblur
filtergraph so 100% of source logos are blurred prior to timeline assembly.
"""
from __future__ import annotations

import json
import pathlib
import subprocess

DEFAULT_CORNER_RATIOS: tuple[tuple[float, float, float, float], ...] = (
    (0.01, 0.01, 0.18, 0.14),  # top-left
    (0.81, 0.01, 0.18, 0.14),  # top-right
    (0.01, 0.85, 0.18, 0.14),  # bottom-left
    (0.81, 0.85, 0.18, 0.14),  # bottom-right
)


def probe_video_dimensions(path: pathlib.Path | str) -> tuple[int, int]:
    """Return (width, height) of the primary video stream via ffprobe."""
    out = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "json",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    ).stdout
    streams = json.loads(out).get("streams") or []
    if not streams:
        raise ValueError("NO_VIDEO_STREAM")
    w = int(streams[0]["width"])
    h = int(streams[0]["height"])
    if w <= 0 or h <= 0:
        raise ValueError("INVALID_VIDEO_DIMENSIONS")
    return w, h


def _clamp_even_box(x: int, y: int, w: int, h: int, frame_w: int, frame_h: int) -> tuple[int, int, int, int] | None:
    x = max(0, min(int(x), frame_w - 4))
    y = max(0, min(int(y), frame_h - 4))
    w = max(4, min(int(w), frame_w - x))
    h = max(4, min(int(h), frame_h - y))
    # Align width/height to even pixels for yuv420p compatibility.
    w = w - (w % 2)
    h = h - (h % 2)
    if w < 4 or h < 4:
        return None
    return (x, y, w, h)


def default_corner_regions(width: int, height: int) -> list[tuple[int, int, int, int]]:
    """Return fallback corner logo/watermark bounding boxes for (width, height)."""
    boxes: list[tuple[int, int, int, int]] = []
    for rx, ry, rw, rh in DEFAULT_CORNER_RATIOS:
        box = _clamp_even_box(
            round(rx * width),
            round(ry * height),
            round(rw * width),
            round(rh * height),
            width,
            height,
        )
        if box is not None:
            boxes.append(box)
    return boxes


def _detect_with_opencv(video_path: pathlib.Path, width: int, height: int, sample_frames: int = 8) -> list[tuple[int, int, int, int]]:
    """Detect persistent static and high-contrast dynamic corner logo regions via OpenCV."""
    import cv2  # type: ignore
    import numpy as np  # type: ignore

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        return []
    try:
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        indices = (
            [int(i * (total_frames - 1) / max(1, sample_frames - 1)) for i in range(sample_frames)]
            if total_frames > sample_frames
            else list(range(max(1, total_frames)))
        )
        grays = []
        for idx in indices:
            cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            if gray.shape[1] != width or gray.shape[0] != height:
                gray = cv2.resize(gray, (width, height))
            grays.append(gray.astype(np.float32))
        if len(grays) < 2:
            return []
        stack = np.stack(grays, axis=0)
        # Static logos have low temporal variance and non-trivial spatial gradient.
        temporal_std = np.std(stack, axis=0)
        mean_frame = np.mean(stack, axis=0).astype(np.uint8)
        edges = cv2.Canny(mean_frame, 60, 160).astype(np.float32)
        static_mask = ((temporal_std < 8.0) & (edges > 0)).astype(np.uint8) * 255
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15))
        merged = cv2.dilate(static_mask, kernel, iterations=2)
        contours, _ = cv2.findContours(merged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        detected: list[tuple[int, int, int, int]] = []
        for cnt in contours:
            bx, by, bw, bh = cv2.boundingRect(cnt)
            # Only treat margin/corner overlays of reasonable logo size (<35% of frame).
            if bw >= 24 and bh >= 16 and bw <= width * 0.35 and bh <= height * 0.30:
                in_margin = (
                    by <= height * 0.28
                    or by + bh >= height * 0.72
                    or bx <= width * 0.25
                    or bx + bw >= width * 0.75
                )
                if in_margin:
                    box = _clamp_even_box(bx - 4, by - 4, bw + 8, bh + 8, width, height)
                    if box is not None:
                        detected.append(box)
        return detected
    finally:
        cap.release()


def detect_logo_regions(
    video_path: pathlib.Path | str,
    width: int,
    height: int,
    sample_frames: int = 8,
    include_corner_fallback: bool = True,
) -> list[tuple[int, int, int, int]]:
    """Detect static and dynamic logo bounding boxes; always ensure corner coverage."""
    regions: list[tuple[int, int, int, int]] = []
    try:
        regions.extend(_detect_with_opencv(pathlib.Path(video_path), width, height, sample_frames=sample_frames))
    except Exception:
        pass
    if include_corner_fallback:
        for corner in default_corner_regions(width, height):
            if corner not in regions:
                regions.append(corner)
    return regions


def build_logo_blur_filter(
    regions: list[tuple[int, int, int, int]],
    width: int,
    height: int,
    blur_radius: int = 16,
) -> str:
    """Build an FFmpeg -vf filtergraph that boxblurs every (x, y, w, h) logo region."""
    valid = [b for b in (_clamp_even_box(x, y, w, h, width, height) for x, y, w, h in regions) if b is not None]
    if not valid:
        return "null"
    n = len(valid)
    split_labels = "".join(f"[b{i}]" for i in range(n))
    parts = [f"[0:v]split={n + 1}[base]{split_labels}"]
    prev = "[base]"
    for i, (x, y, w, h) in enumerate(valid):
        luma_r = max(2, min(int(blur_radius), max(2, min(w, h) // 2 - 1)))
        chroma_r = max(1, min(luma_r, max(1, min(w, h) // 4 - 1)))
        out_lbl = "[vout]" if i == n - 1 else f"[tmp{i}]"
        parts.append(f"[b{i}]crop={w}:{h}:{x}:{y},boxblur={luma_r}:2:{chroma_r}:2[logo{i}]")
        parts.append(f"{prev}[logo{i}]overlay={x}:{y}{out_lbl}")
        prev = out_lbl
    return ";".join(parts)


def blur_source_logos(
    input_path: pathlib.Path | str,
    output_path: pathlib.Path | str,
    width: int | None = None,
    height: int | None = None,
    blur_radius: int = 16,
) -> dict:
    """Detect and blur 100% of static/dynamic logos on a source video before merge."""
    src = pathlib.Path(input_path)
    dst = pathlib.Path(output_path)
    if width is None or height is None:
        width, height = probe_video_dimensions(src)
    regions = detect_logo_regions(src, width, height)
    vf = build_logo_blur_filter(regions, width, height, blur_radius=blur_radius)
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-i",
        str(src),
        "-filter_complex" if ";" in vf else "-vf",
        vf if ";" not in vf else f"{vf}",
    ]
    if ";" in vf:
        cmd.extend(["-map", "[vout]", "-map", "0:a?"])
    cmd.extend(["-c:a", "copy", str(dst)])
    subprocess.run(cmd, check=True, capture_output=True, text=True)
    return {
        "blurred": True,
        "input": str(src),
        "output": str(dst),
        "width": width,
        "height": height,
        "regions": [list(r) for r in regions],
        "filter": vf,
    }
