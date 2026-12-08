"""Turns a sentence into speech.

POST /speak with {"text": "..."} answers with raw sound: 16 bit little endian PCM, mono, 16 kHz,
which is what the robots play. POST /transcribe takes sound in that same form and answers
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


def synthesise(text: str) -> bytes:
    language = "en-gb" if VOICE.startswith("b") else "en-us"
    with synthesis:
        samples, rate = model.create(text, voice=VOICE, speed=SPEED, lang=language)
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
        text = self.read_text()
        if text is None:
            return self.send_error(400, f"Send {{\"text\": \"...\"}} with 1 to {MAX_TEXT} characters")
        self.answer(200, "audio/L16", synthesise(text))

    def transcribe(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= listen.MAX_BODY or length % 2:
            return self.send_error(400, "Send 16 bit PCM at 16 kHz, 30 seconds at most")
        text = listen.transcribe(self.rfile.read(length))
        self.answer(200, "application/json", json.dumps({"text": text}).encode())

    def read_text(self) -> str | None:
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            return None
        try:
            text = json.loads(self.rfile.read(length))["text"]
        except (ValueError, KeyError, TypeError):
            return None
        return text if isinstance(text, str) and 0 < len(text.strip()) <= MAX_TEXT else None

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
