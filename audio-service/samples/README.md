# Classroom Audio Samples & Benchmark Guide

Do **not** commit large private classroom recordings to Git — `samples/raw/` and `samples/cleaned/` are gitkept for local evaluation.

---

## 1. What to Record (Real Classroom Audio)

Record **2–3 short clips (3–5 minutes each)** for Word Error Rate (WER) evaluation and **1 long clip (~30 minutes)** for real-time speed/RTF timing:

1. **Placement:** Put your phone on the desk near the front row (within ~2–4 m of the lecturer), mic unobstructed.
2. **Noise variety (across the 2–3 short clips):**
   - `lecture_quiet_3m.wav`: Normal classroom, low background chatter.
   - `lecture_fan_3m.wav`: Projector / ceiling fan / AC hum present.
   - `lecture_noisy_3m.wav`: Hallway noise, shuffling desks, or light student murmur.
3. **Timing clip (~30 min):**
   - `lecture_full_30m.wav`: Continuous ~30-minute lecture segment to measure `noisereduce` + `faster-whisper small (int8)` end-to-end runtime and Real-Time Factor (RTF).

> **Format Note:** Scripts read **16 kHz mono WAV** (or standard PCM WAV). If your phone records `.m4a` or `.mp3`, convert it first using FFmpeg:
> ```bash
> ffmpeg -y -i phone_recording.m4a -ar 16000 -ac 1 -c:a pcm_s16le audio-service/samples/raw/lecture_fan_3m.wav
> ```

---

## 2. Reference Transcripts for WER

For each short clip you want to score for WER, create a matching `.txt` file with the **exact same filename stem** inside `evaluation/reference_transcripts/`:

```text
audio-service/samples/raw/lecture_fan_3m.wav
evaluation/reference_transcripts/lecture_fan_3m.txt
```

How to write each reference transcript cleanly:
- Listen to the 3–5 minute clip carefully and transcribe what the lecturer **actually said** (no paraphrasing, no extra notes).
- Use normal plain prose sentences (don't worry about casing or punctuation — `benchmark_wer.py` lowercases and strips punctuation consistently on both reference and Whisper output before scoring with `jiwer`).
- Expand spoken numbers consistently if desired (e.g., write `"twenty one"` or `"21"` consistently, though minor differences are expected).

---

## 3. Exact Commands to Run

Run from the repository root (`Notewise/`):

### A. Speed, RTF, Word Count, Repetition & SNR Benchmark (`compare_samples.py`)
Denoises every `.wav` in `audio-service/samples/raw/` into `audio-service/samples/cleaned/`, runs `faster-whisper` (`small`, `int8`, `vad_filter=True`), and writes CSV + Markdown reports to `audio-service/samples/`:
```powershell
cd audio-service
.\venv\Scripts\python.exe -m scripts.compare_samples --format both
```

### B. WER & Parameter Sweep Benchmark (`benchmark_wer.py`)
Compares `raw` audio vs `noisereduce` settings (`prop_decrease` = `0.5, 0.8, 1.0` × `stationary` = `False, True`) using `jiwer` against `evaluation/reference_transcripts/<same-name>.txt`:
```powershell
.\audio-service\venv\Scripts\python.exe evaluation\wer\benchmark_wer.py
```
Outputs are saved to `evaluation/wer/wer_sweep_report.csv` and `evaluation/wer/wer_sweep_report.md`.
