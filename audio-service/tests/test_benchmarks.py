"""Unit tests for ISSUE 6 benchmark and WER sweep utilities (using mocked Whisper)."""
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import soundfile as sf

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT / "evaluation" / "wer") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "evaluation" / "wer"))

from scripts.compare_samples import (
    benchmark_directory,
    detect_repeated_lines,
    format_markdown_table,
    main as compare_main,
)
import benchmark_wer


class _FakeWhisperModel:
    def __init__(self, segments_by_call=None):
        self.calls = []
        self.segments_by_call = segments_by_call or [
            SimpleNamespace(start=0.0, end=1.0, text="Operating systems manage virtual memory."),
            SimpleNamespace(start=1.0, end=2.0, text="Paging prevents external fragmentation."),
        ]

    def transcribe(self, path_str: str, vad_filter: bool = False):
        self.calls.append((path_str, vad_filter))
        return iter(self.segments_by_call), SimpleNamespace(language="en", duration=2.0)


def _write_test_wav(path: Path, seconds: float = 1.5, sr: int = 16000) -> None:
    t = np.linspace(0, seconds, int(sr * seconds), endpoint=False, dtype=np.float32)
    signal = 0.25 * np.sin(2 * np.pi * 440.0 * t) + 0.01 * np.sin(2 * np.pi * 60.0 * t)
    sf.write(str(path), signal.astype(np.float32), sr, subtype="PCM_16")


def test_compare_samples_empty_dir_graceful(tmp_path: Path, capsys):
    raw_dir = tmp_path / "raw"
    cleaned_dir = tmp_path / "cleaned"
    raw_dir.mkdir()
    rc = compare_main(["--raw", str(raw_dir), "--cleaned", str(cleaned_dir)])
    captured = capsys.readouterr()
    assert rc == 0
    assert "No .wav audio files found" in captured.out


def test_detect_repeated_lines_flags_hallucination_loops():
    clean_segs = [
        {"text": "First sentence here."},
        {"text": "Second distinct sentence."},
    ]
    assert detect_repeated_lines(clean_segs) == (0, [])

    loop_segs = [
        {"text": "Thank you for watching."},
        {"text": "Thank you for watching!"},
        {"text": "thank you for watching"},
        {"text": "Next topic begins."},
    ]
    count, examples = detect_repeated_lines(loop_segs)
    assert count == 2
    assert len(examples) >= 1


def test_benchmark_directory_metrics_and_markdown(tmp_path: Path):
    raw_dir = tmp_path / "raw"
    cleaned_dir = tmp_path / "cleaned"
    raw_dir.mkdir()
    _write_test_wav(raw_dir / "clip_a.wav")

    fake_model = _FakeWhisperModel()
    rows = benchmark_directory(raw_dir, cleaned_dir, whisper_model=fake_model)

    assert len(rows) == 1
    row = rows[0]
    assert row["file"] == "clip_a.wav"
    assert row["duration_s"] > 1.0
    assert row["noisereduce_s"] >= 0.0
    assert row["whisper_s"] >= 0.0
    assert row["whisper_rtf"] >= 0.0
    assert row["total_rtf"] >= row["whisper_rtf"]
    assert row["word_count"] == 9
    assert row["repeated_lines"] == 0
    assert (cleaned_dir / "clip_a.wav").exists()
    assert len(fake_model.calls) == 1
    assert fake_model.calls[0][1] is True  # vad_filter=True enforced

    md = format_markdown_table(rows)
    assert "| file | duration_s |" in md
    assert "clip_a.wav" in md


def test_wer_sweep_empty_dirs_graceful(tmp_path: Path, capsys):
    raw_dir = tmp_path / "raw"
    ref_dir = tmp_path / "refs"
    raw_dir.mkdir()
    ref_dir.mkdir()
    rc = benchmark_wer.main(["--raw-dir", str(raw_dir), "--ref-dir", str(ref_dir)])
    captured = capsys.readouterr()
    assert rc == 0
    assert "No paired audio + reference transcripts found" in captured.out


def test_wer_sweep_normalization_and_parameter_matrix(tmp_path: Path):
    raw_dir = tmp_path / "raw"
    ref_dir = tmp_path / "refs"
    raw_dir.mkdir()
    ref_dir.mkdir()

    _write_test_wav(raw_dir / "demo_clip.wav")
    # Matches fake model words except punctuation/casing -> normalized WER must be 0.0
    (ref_dir / "demo_clip.txt").write_text(
        "OPERATING SYSTEMS manage virtual memory! Paging prevents external fragmentation?",
        encoding="utf-8",
    )

    assert benchmark_wer.normalize_for_wer("Hello, World!!") == "hello world"

    fake_model = _FakeWhisperModel()
    rows, missing_refs = benchmark_wer.run_wer_sweep(
        raw_dir,
        ref_dir,
        whisper_model=fake_model,
        prop_grid=[0.5, 0.8, 1.0],
        stationary_grid=[False, True],
    )

    assert missing_refs == []
    # 1 raw + (2 stationary * 3 prop_decrease) = 7 configurations
    assert len(rows) == 7
    assert rows[0]["config"] == "raw"
    assert rows[0]["wer"] == 0.0
    configs = {r["config"] for r in rows}
    assert "nr(stationary=False,prop=0.5)" in configs
    assert "nr(stationary=True,prop=1.0)" in configs
