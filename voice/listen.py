"""Turns speech into text with a Whisper model, in whichever language is spoken."""
import os
import threading

import ctranslate2
import numpy as np
from faster_whisper import WhisperModel

# 30 seconds of 16 bit PCM at 16 kHz, the longest piece the model takes at once.
MAX_BODY = 30 * 16_000 * 2
# Whisper makes up words for noise. A part it rates this likely to be silence is left out.
MAX_NO_SPEECH = 0.6
# A code such as "fr" or "en" holds the model to one language, "auto" or empty detects it for each piece.
LANGUAGE = os.environ.get("CTOS_HEARING_LANGUAGE") or None
if LANGUAGE == "auto":
    LANGUAGE = None

DEVICE = "cuda" if ctranslate2.get_cuda_device_count() else "cpu"
# int8 keeps the memory low enough to share an 8 GB card with speech and face recognition.
model = WhisperModel("hearing", device=DEVICE, compute_type="int8_float32" if DEVICE == "cuda" else "int8")
print(f"hearing on {DEVICE}", flush=True)
# One piece at a time: the model already uses the whole device.
busy = threading.Lock()


def transcribe(pcm: bytes) -> str:
    samples = np.frombuffer(pcm, "<i2").astype(np.float32) / 32768
    with busy:
        parts, _ = model.transcribe(samples, language=LANGUAGE, vad_filter=True, beam_size=1, condition_on_previous_text=False)
        return " ".join(part.text.strip() for part in parts if part.no_speech_prob < MAX_NO_SPEECH)
