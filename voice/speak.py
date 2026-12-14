"""Turns a sentence into speech.

POST /speak with {"text": "..."} answers with raw sound: 16 bit little endian PCM, mono, 16 kHz,
which is what the robots play. Add "voice": "monika" to hear one of the voices of voices.py instead of CTOS_VOICE. POST /transcribe takes sound in that same form and answers
{"text": "..."}, see listen.py. GET /healthz answers once the models are loaded.
"""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime
import soxr
from kokoro_onnx import Kokoro

import listen
from voices import BLENDS, Blend

PORT = 8090
OUTPUT_RATE = 16_000
MAX_TEXT = 300
MAX_BODY = 4_096
VOICE = os.environ.get("CTOS_VOICE") or "bf_emma"
SPEED = float(os.environ.get("CTOS_VOICE_SPEED") or "0.82")

onnxruntime.disable_telemetry_events()
if "CUDAExecutionProvider" in onnxruntime.get_available_providers():
    # Loads the CUDA libraries installed as Python packages.
    onnxruntime.preload_dlls()
    os.environ["ONNX_PROVIDER"] = "CUDAExecutionProvider"
model = Kokoro("model.onnx", "voices.bin")
# One sentence at a time: synthesis already uses every core.
synthesis = threading.Lock()


def speak_blend(text: str, blend: Blend) -> tuple[np.ndarray, float]:
    """The sound, and the rate to read it at. Read faster than it was made, it comes out higher in pitch and
    resonance alike, so it is made that much slower first to keep the tempo.
    """
    style = sum(model.get_voice_style(name) * weight for name, weight in blend.parts.items())
    raised = 2 ** (blend.semitones / 12)
    with synthesis:
        samples, rate = model.create(
            text, voice=style, speed=blend.speed / raised, lang=blend.language,
            sentence_pause=blend.sentence_pause, clause_pause=blend.clause_pause,
        )
    return samples, rate * raised


def synthesise(text: str, voice: str = VOICE) -> bytes:
    blend = BLENDS.get(voice)
    if blend:
        samples, rate = speak_blend(text, blend)
    else:
        language = "en-gb" if voice.startswith("b") else "en-us"
        with synthesis:
            samples, rate = model.create(text, voice=voice, speed=SPEED, lang=language)
    resampled = soxr.resample(samples, rate, OUTPUT_RATE)
    return (np.clip(resampled, -1.0, 1.0) * 32767).astype("<i2").tobytes()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/healthz":
            self.answer(200, "text/plain", b"ok")
        else:
            self.send_error(404)

    def do_POST(self) -> None:
        if self.path == "/transcribe":
            return self.transcribe()
        if self.path != "/speak":
            return self.send_error(404)
        request = self.read_request()
        if request is None:
            return self.send_error(400, f"Send {{\"text\": \"...\"}} with 1 to {MAX_TEXT} characters")
        text, voice = request
        if voice != VOICE and voice not in BLENDS:
            return self.send_error(400, f"Unknown voice, choose among: {', '.join(BLENDS)}")
        self.answer(200, "audio/L16", synthesise(text, voice))

    def transcribe(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= listen.MAX_BODY or length % 2:
            return self.send_error(400, "Send 16 bit PCM at 16 kHz, 30 seconds at most")
        text = listen.transcribe(self.rfile.read(length))
        self.answer(200, "application/json", json.dumps({"text": text}).encode())

    def read_request(self) -> tuple[str, str] | None:
        """The text to say and the voice to say it in."""
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            return None
        try:
            body = json.loads(self.rfile.read(length))
            text, voice = body["text"], body.get("voice", VOICE)
        except (ValueError, KeyError, TypeError, AttributeError):
            return None
        is_sayable = isinstance(text, str) and 0 < len(text.strip()) <= MAX_TEXT and isinstance(voice, str)
        return (text, voice) if is_sayable else None

    def answer(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass  # the sentences carry names of people, and what was heard is theirs


if __name__ == "__main__":
    synthesise("Ready.")  # the first sentence loads the graphics card, nobody should wait for that
    listen.transcribe(bytes(OUTPUT_RATE * 2))
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
