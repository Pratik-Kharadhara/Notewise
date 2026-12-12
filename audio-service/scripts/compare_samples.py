"""Before/after benchmark over real classroom recordings.

Usage (from audio-service/):
    python -m scripts.compare_samples
    python -m scripts.compare_samples --format md
Reads samples/raw/*.wav -> writes cleaned audio to samples/cleaned/*.wav
and outputs timing, RTF, word count, repeated-line detection, and SNR as CSV/Markdown.
"""
import argparse
import csv
import re
import time
from pathlib import Path
from typing import Any

import soundfile as sf

from app.services.metrics import estimate_snr_db
from app.services.noise_reduction import reduce_noise_wav

ROOT = Path(__file__).resolve().parent.parent / "samples"


def _snr(audio, sr) -> float | None:
    try:
        return estimate_snr_db(audio, sr)
    except ValueError:  # silent / too short / too little non-silent audio
        return None


def detect_repeated_lines(segments: list[dict[str, Any]]) -> tuple[int, list[str]]:
    """Detect consecutive duplicate or excessive loop hallucinations across Whisper segments."""
    if not segments:
        return 0, []

    repeated_count = 0
    examples: list[str] = []
    prev_norm = ""

    for seg in segments:
        raw_text = str(seg.get("text", "")).strip()
        norm = re.sub(r"[^\w\s]", "", raw_text.lower()).strip()
        if not norm:
            continue
        if norm == prev_norm:
            repeated_count += 1
            if raw_text not in examples and len(examples) < 5:
                examples.append(raw_text)
        prev_norm = norm

    return repeated_count, examples


def format_markdown_table(rows: list[dict[str, Any]]) -> str:
    if not rows:
        return ""
    headers = list(rows[0].keys())
    sep = ["---"] * len(headers)
    lines = [
        "| " + " | ".join(headers) + " |",
        "| " + " | ".join(sep) + " |",
    ]
    for r in rows:
        vals = ["n/a" if r[h] is None else str(r[h]) for h in headers]
        lines.append("| " + " | ".join(vals) + " |")
    return "\n".join(lines) + "\n"


def _transcribe_file(wav_path: Path, model: Any) -> dict[str, Any]:
    raw_segments, _info = model.transcribe(str(wav_path), vad_filter=True)
    segments: list[dict[str, Any]] = []
    text_parts: list[str] = []
    for seg in raw_segments:
        cleaned_text = (seg.text or "").strip()
        if not cleaned_text:
            continue
        segments.append(
            {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": cleaned_text,
            }
        )
        text_parts.append(cleaned_text)

    full_text = " ".join(text_parts).strip()
    word_count = len(full_text.split()) if full_text else 0
    rep_count, rep_examples = detect_repeated_lines(segments)
    return {
        "full_text": full_text,
        "segments": segments,
        "word_count": word_count,
        "repeated_lines": rep_count,
        "repeated_examples": rep_examples,
    }


def benchmark_directory(
    raw_dir: Path,
    cleaned_dir: Path,
    whisper_model: Any | None = None,
) -> list[dict[str, Any]]:
    cleaned_dir.mkdir(parents=True, exist_ok=True)
    files = sorted(raw_dir.glob("*.wav"))
    if not files:
        return []

    if whisper_model is None:
        from faster_whisper import WhisperModel

        whisper_model = WhisperModel("small", device="cpu", compute_type="int8")

    rows: list[dict[str, Any]] = []
    for f in files:
        out = cleaned_dir / f.name
        t_nr0 = time.perf_counter()
        reduce_noise_wav(f, out)
        nr_secs = time.perf_counter() - t_nr0

        before, sr = sf.read(str(f), dtype="float32", always_2d=True)
        after, _ = sf.read(str(out), dtype="float32", always_2d=True)
        duration_s = max(len(before) / sr, 1e-6)
        b_snr, a_snr = _snr(before, sr), _snr(after, sr)

        t_asr0 = time.perf_counter()
        tx = _transcribe_file(out, whisper_model)
        asr_secs = time.perf_counter() - t_asr0

        whisper_rtf = asr_secs / duration_s
        total_rtf = (nr_secs + asr_secs) / duration_s

        rows.append(
            {
                "file": f.name,
                "duration_s": round(duration_s, 2),
                "noisereduce_s": round(nr_secs, 2),
                "whisper_s": round(asr_secs, 2),
                "whisper_rtf": round(whisper_rtf, 3),
                "total_rtf": round(total_rtf, 3),
                "word_count": tx["word_count"],
                "repeated_lines": tx["repeated_lines"],
                "snr_before_db": None if b_snr is None else round(b_snr, 2),
                "snr_after_db": None if a_snr is None else round(a_snr, 2),
                "snr_gain_db": None if a_snr is None or b_snr is None else round(a_snr - b_snr, 2),
            }
        )

    return rows


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Benchmark noisereduce + faster-whisper small (int8) on samples/raw/*.wav")
    p.add_argument("--raw", type=Path, default=ROOT / "raw")
    p.add_argument("--cleaned", type=Path, default=ROOT / "cleaned")
    p.add_argument("--report", type=Path, default=ROOT / "benchmark_report.csv")
    p.add_argument("--md-report", type=Path, default=ROOT / "benchmark_report.md")
    p.add_argument("--format", choices=["csv", "md", "both"], default="both")
    args = p.parse_args(argv)

    args.raw.mkdir(parents=True, exist_ok=True)
    args.cleaned.mkdir(parents=True, exist_ok=True)

    rows = benchmark_directory(args.raw, args.cleaned)
    if not rows:
        non_wav = [f.name for f in sorted(args.raw.iterdir()) if f.is_file() and f.name != ".gitkeep"]
        print(f"No .wav audio files found in {args.raw}.")
        if non_wav:
            print(f"Found non-WAV files ({', '.join(non_wav)}). Convert them to 16 kHz mono WAV first with ffmpeg.")
        print(f"See {ROOT / 'README.md'} for recording, naming, and placement instructions.")
        return 0

    md_table = format_markdown_table(rows)
    print(md_table)

    if args.format in ("csv", "both"):
        with args.report.open("w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=list(rows[0]))
            w.writeheader()
            w.writerows(rows)
        print(f"CSV report saved to {args.report}")

    if args.format in ("md", "both"):
        args.md_report.write_text("# Audio Benchmark Report\n\n" + md_table, encoding="utf-8")
        print(f"Markdown report saved to {args.md_report}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
