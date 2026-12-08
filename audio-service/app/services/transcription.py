"""Speech-to-text transcription using faster-whisper."""
import logging
import threading
from pathlib import Path
from typing import Any

import soundfile as sf
from faster_whisper import WhisperModel

from app.core.config import settings
from app.core.errors import AudioServiceError, CorruptedAudioError, ProcessingError

logger = logging.getLogger("audio-service")

_model_lock = threading.Lock()
_cached_model: WhisperModel | None = None


def get_whisper_model() -> WhisperModel:
    """Lazily load and cache the configured faster-whisper model."""
    global _cached_model
    if _cached_model is not None:
        return _cached_model

    with _model_lock:
        if _cached_model is None:
            logger.info(
                "Loading faster-whisper model=%s device=%s compute_type=%s",
                settings.whisper_model,
                settings.whisper_device,
                settings.whisper_compute_type,
            )
            _cached_model = WhisperModel(
                settings.whisper_model,
                device=settings.whisper_device,
                compute_type=settings.whisper_compute_type,
            )
    return _cached_model


def _validate_wav_file(input_path: Path) -> None:
    """Ensure the uploaded file is a readable, non-trivial WAV file."""
    try:
        info = sf.info(str(input_path))
        if info.format != "WAV":
            raise CorruptedAudioError("File is not a valid WAV file")
        if info.frames < settings.min_samples:
            raise CorruptedAudioError("Audio is empty or too short to transcribe")
    except AudioServiceError:
        raise
    except RuntimeError as exc:
        raise CorruptedAudioError("Corrupted or unreadable WAV file") from exc


def transcribe_wav(input_path: Path) -> dict[str, Any]:
    """Transcribe a WAV file into full text and timestamped segments."""
    _validate_wav_file(input_path)

    try:
        model = get_whisper_model()
        raw_segments, info = model.transcribe(
            str(input_path),
            vad_filter=settings.whisper_vad_filter,
        )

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

        return {
            "full_text": full_text,
            "segments": segments,
            "word_count": word_count,
            "language": getattr(info, "language", None),
            "duration": round(float(getattr(info, "duration", 0.0)), 3),
        }
    except AudioServiceError:
        raise
    except Exception as exc:
        logger.exception("Whisper transcription failed")
        raise ProcessingError("Audio transcription failed") from exc
