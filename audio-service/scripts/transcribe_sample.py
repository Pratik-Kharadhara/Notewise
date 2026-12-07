"""Standalone faster-whisper smoke-test script (not wired into the pipeline).

Usage (from audio-service/ with venv activated):
    python -m scripts.transcribe_sample path/to/audio.wav
    python scripts/transcribe_sample.py path/to/audio.wav
"""
import argparse
from pathlib import Path

from faster_whisper import WhisperModel

SAMPLES_DIR = Path(__file__).resolve().parent.parent / "samples"


def _format_ts(seconds: float) -> str:
    mins, secs = divmod(seconds, 60)
    hours, mins = divmod(int(mins), 60)
    if hours > 0:
        return f"{hours:02d}:{mins:02d}:{secs:05.2f}"
    return f"{mins:02d}:{secs:05.2f}"


def _find_default_sample() -> Path | None:
    for folder in (SAMPLES_DIR / "cleaned", SAMPLES_DIR / "raw"):
        if folder.exists():
            wavs = sorted(folder.glob("*.wav"))
            if wavs:
                return wavs[0]
    return None


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Transcribe a single audio file with faster-whisper (small, cpu, int8, vad_filter=True)."
    )
    parser.add_argument(
        "audio_path",
        nargs="?",
        type=Path,
        default=None,
        help="Path to the audio file to transcribe (defaults to first .wav in samples/cleaned or samples/raw).",
    )
    args = parser.parse_args()

    audio_path = args.audio_path or _find_default_sample()
    if audio_path is None:
        raise SystemExit(
            "No audio file specified and no .wav files found in samples/cleaned/ or samples/raw/.\n"
            "Usage: python -m scripts.transcribe_sample path/to/audio.wav"
        )
    if not audio_path.is_file():
        raise SystemExit(f"Audio file not found: {audio_path}")

    print(f"Loading faster-whisper 'small' model (device='cpu', compute_type='int8')...")
    model = WhisperModel("small", device="cpu", compute_type="int8")

    print(f"Transcribing {audio_path} (vad_filter=True)...")
    segments, info = model.transcribe(str(audio_path), vad_filter=True)

    print(
        f"Detected language: {info.language} (probability={info.language_probability:.2f}, "
        f"duration={info.duration:.2f}s)\n"
    )

    count = 0
    for seg in segments:
        count += 1
        print(f"[{_format_ts(seg.start)} -> {_format_ts(seg.end)}] {seg.text.strip()}")

    if count == 0:
        print("(No speech segments detected.)")


if __name__ == "__main__":
    main()
