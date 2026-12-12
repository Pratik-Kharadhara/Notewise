"""WER sweep benchmark using jiwer across raw vs denoised classroom audio.

Compares faster-whisper (small, int8, vad_filter=True) transcripts against human reference texts
in `evaluation/reference_transcripts/<same-name>.txt` for:
- raw (uncleaned) audio
- denoised audio across `noisereduce` aggressiveness (`prop_decrease`: 0.5, 0.8, 1.0)
  and `stationary` (True vs False).

Run from repo root using audio-service's virtualenv:
    audio-service\\venv\\Scripts\\python.exe evaluation\\wer\\benchmark_wer.py
"""
from __future__ import annotations

import argparse
import csv
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import jiwer

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
AUDIO_SERVICE_DIR = REPO_ROOT / "audio-service"
if str(AUDIO_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(AUDIO_SERVICE_DIR))

from app.services.noise_reduction import reduce_noise_wav
from scripts.compare_samples import _transcribe_file, format_markdown_table

DEFAULT_RAW_DIR = AUDIO_SERVICE_DIR / "samples" / "raw"
DEFAULT_REF_DIR = REPO_ROOT / "evaluation" / "reference_transcripts"
DEFAULT_CSV_OUT = REPO_ROOT / "evaluation" / "wer" / "wer_sweep_report.csv"
DEFAULT_MD_OUT = REPO_ROOT / "evaluation" / "wer" / "wer_sweep_report.md"

PROP_DECREASE_GRID = [0.5, 0.8, 1.0]
STATIONARY_GRID = [False, True]


def normalize_for_wer(text: str) -> str:
    """Consistent ASR text normalization: lowercase, strip punctuation, collapse whitespace."""
    cleaned = re.sub(r"[^\w\s]", " ", text.lower())
    return " ".join(cleaned.split())


def score_transcript(reference_text: str, hypothesis_text: str) -> dict[str, Any]:
    """Compute jiwer WER metrics after consistent reference/hypothesis normalization."""
    ref_norm = normalize_for_wer(reference_text)
    hyp_norm = normalize_for_wer(hypothesis_text)

    if not ref_norm:
        return {
            "wer": 0.0 if not hyp_norm else 1.0,
            "substitutions": 0,
            "deletions": 0,
            "insertions": len(hyp_norm.split()),
            "ref_words": 0,
            "hyp_words": len(hyp_norm.split()),
        }

    out = jiwer.process_words(ref_norm, hyp_norm)
    return {
        "wer": round(float(out.wer), 4),
        "substitutions": int(out.substitutions),
        "deletions": int(out.deletions),
        "insertions": int(out.insertions),
        "ref_words": len(ref_norm.split()),
        "hyp_words": len(hyp_norm.split()),
    }


def run_wer_sweep(
    raw_dir: Path,
    ref_dir: Path,
    whisper_model: Any | None = None,
    prop_grid: list[float] | None = None,
    stationary_grid: list[bool] | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Evaluate all paired (raw/<stem>.wav, reference_transcripts/<stem>.txt) clips."""
    raw_dir.mkdir(parents=True, exist_ok=True)
    ref_dir.mkdir(parents=True, exist_ok=True)

    wav_files = {p.stem: p for p in sorted(raw_dir.glob("*.wav"))}
    ref_files = {p.stem: p for p in sorted(ref_dir.glob("*.txt"))}
    paired_stems = sorted(set(wav_files) & set(ref_files))
    missing_refs = sorted(set(wav_files) - set(ref_files))

    if not paired_stems:
        return [], missing_refs

    if whisper_model is None:
        from faster_whisper import WhisperModel

        whisper_model = WhisperModel("small", device="cpu", compute_type="int8")

    props = prop_grid or PROP_DECREASE_GRID
    stationaries = stationary_grid if stationary_grid is not None else STATIONARY_GRID

    rows: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="notewise-wer-") as tmp_dir:
        tmp_path = Path(tmp_dir)

        for stem in paired_stems:
            wav_path = wav_files[stem]
            ref_text = ref_files[stem].read_text(encoding="utf-8")

            # 1. Baseline: raw audio
            t0 = time.perf_counter()
            raw_tx = _transcribe_file(wav_path, whisper_model)
            raw_time = time.perf_counter() - t0
            raw_score = score_transcript(ref_text, raw_tx["full_text"])
            raw_wer = raw_score["wer"]

            rows.append(
                {
                    "clip": stem,
                    "config": "raw",
                    "stationary": "-",
                    "prop_decrease": "-",
                    "wer": raw_wer,
                    "wer_pct": round(raw_wer * 100, 2),
                    "delta_vs_raw_pct": 0.0,
                    "substitutions": raw_score["substitutions"],
                    "deletions": raw_score["deletions"],
                    "insertions": raw_score["insertions"],
                    "repeated_lines": raw_tx["repeated_lines"],
                    "nr_s": 0.0,
                    "whisper_s": round(raw_time, 2),
                }
            )

            # 2. Denoised parameter sweep
            for stat in stationaries:
                for prop in props:
                    cleaned_wav = tmp_path / f"{stem}_stat-{int(stat)}_prop-{prop}.wav"
                    t_nr0 = time.perf_counter()
                    reduce_noise_wav(wav_path, cleaned_wav, stationary=stat, prop_decrease=prop)
                    nr_time = time.perf_counter() - t_nr0

                    t_asr0 = time.perf_counter()
                    clean_tx = _transcribe_file(cleaned_wav, whisper_model)
                    asr_time = time.perf_counter() - t_asr0

                    score = score_transcript(ref_text, clean_tx["full_text"])
                    wer_val = score["wer"]
                    delta_pct = round((wer_val - raw_wer) * 100, 2)

                    rows.append(
                        {
                            "clip": stem,
                            "config": f"nr(stationary={stat},prop={prop})",
                            "stationary": str(stat),
                            "prop_decrease": prop,
                            "wer": wer_val,
                            "wer_pct": round(wer_val * 100, 2),
                            "delta_vs_raw_pct": delta_pct,
                            "substitutions": score["substitutions"],
                            "deletions": score["deletions"],
                            "insertions": score["insertions"],
                            "repeated_lines": clean_tx["repeated_lines"],
                            "nr_s": round(nr_time, 2),
                            "whisper_s": round(asr_time, 2),
                        }
                    )

    return rows, missing_refs


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate WER (jiwer) across raw & denoised classroom clips")
    parser.add_argument("--raw-dir", type=Path, default=DEFAULT_RAW_DIR)
    parser.add_argument("--ref-dir", type=Path, default=DEFAULT_REF_DIR)
    parser.add_argument("--csv-out", type=Path, default=DEFAULT_CSV_OUT)
    parser.add_argument("--md-out", type=Path, default=DEFAULT_MD_OUT)
    args = parser.parse_args(argv)

    rows, missing_refs = run_wer_sweep(args.raw_dir, args.ref_dir)

    if missing_refs:
        print(
            f"Note: {len(missing_refs)} audio file(s) lack matching reference transcripts in {args.ref_dir}: "
            + ", ".join(f"{s}.txt" for s in missing_refs)
        )

    if not rows:
        print(
            "No paired audio + reference transcripts found to score.\n"
            f"  1. Put classroom .wav clips in: {args.raw_dir}\n"
            f"  2. Put matching reference .txt files in: {args.ref_dir} (e.g. clip1.wav -> clip1.txt)\n"
            f"See {AUDIO_SERVICE_DIR / 'samples' / 'README.md'} for instructions."
        )
        return 0

    md_table = format_markdown_table(rows)
    print(md_table)

    args.csv_out.parent.mkdir(parents=True, exist_ok=True)
    with args.csv_out.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)

    args.md_out.parent.mkdir(parents=True, exist_ok=True)
    args.md_out.write_text("# Classroom WER Parameter Sweep (jiwer)\n\n" + md_table, encoding="utf-8")

    print(f"CSV saved to {args.csv_out}")
    print(f"Markdown saved to {args.md_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
