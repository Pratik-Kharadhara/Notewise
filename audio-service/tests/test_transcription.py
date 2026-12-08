from types import SimpleNamespace

from app.core.config import settings
from app.services import transcription


def _post(client, name, content):
    return client.post("/transcribe", files={"file": (name, content, "audio/wav")})


def test_transcribe_returns_segments_and_word_count(client, make_wav, monkeypatch):
    captured = {}

    class FakeModel:
        def transcribe(self, path, vad_filter=True):
            captured["path"] = path
            captured["vad_filter"] = vad_filter
            segs = [
                SimpleNamespace(start=0.0, end=2.45, text=" Virtual memory separates "),
                SimpleNamespace(start=2.5, end=5.0, text="   "),
                SimpleNamespace(start=5.1, end=8.2, text="logical pages from frames."),
            ]
            info = SimpleNamespace(language="en", duration=8.2)
            return segs, info

    monkeypatch.setattr(transcription, "get_whisper_model", lambda: FakeModel())

    r = _post(client, "lecture.wav", make_wav(duration=2.0, sr=16000, channels=1))
    assert r.status_code == 200
    body = r.json()

    assert captured["vad_filter"] is True
    assert body["full_text"] == "Virtual memory separates logical pages from frames."
    assert body["word_count"] == 7
    assert body["language"] == "en"
    assert body["duration"] == 8.2
    assert body["segments"] == [
        {"start": 0.0, "end": 2.45, "text": "Virtual memory separates"},
        {"start": 5.1, "end": 8.2, "text": "logical pages from frames."},
    ]


def test_transcribe_rejects_wrong_extension(client, make_wav):
    r = _post(client, "lecture.mp3", make_wav())
    assert r.status_code == 400
    assert r.json()["error"] == "INVALID_FILE_TYPE"


def test_transcribe_rejects_corrupted_wav(client):
    r = _post(client, "bad.wav", b"not a wav file")
    assert r.status_code == 400
    assert r.json()["error"] == "CORRUPTED_AUDIO"


def test_transcribe_rejects_too_short(client, make_wav):
    r = _post(client, "tiny.wav", make_wav(duration=0.005))
    assert r.status_code == 400
    assert r.json()["error"] == "CORRUPTED_AUDIO"


def test_transcribe_rejects_oversized(client, make_wav, monkeypatch):
    monkeypatch.setattr(settings, "max_file_size_mb", 0.01)
    r = _post(client, "big.wav", make_wav(duration=2.0))
    assert r.status_code == 413
    assert r.json()["error"] == "FILE_TOO_LARGE"


def test_transcribe_missing_file_field(client):
    r = client.post("/transcribe")
    assert r.status_code == 422
    assert r.json()["error"] == "INVALID_REQUEST"


def test_transcribe_maps_model_exception_to_500(client, make_wav, monkeypatch):
    class BrokenModel:
        def transcribe(self, path, vad_filter=True):
            raise RuntimeError("ctranslate2 out of memory")

    monkeypatch.setattr(transcription, "get_whisper_model", lambda: BrokenModel())

    r = _post(client, "lecture.wav", make_wav(duration=2.0))
    assert r.status_code == 500
    assert r.json()["error"] == "PROCESSING_FAILED"
