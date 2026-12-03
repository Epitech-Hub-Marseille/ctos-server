"""Finds the faces in a picture and turns each into a signature.

POST /faces with a JPEG answers {"faces": [{"box": [left, top, right, bottom], "embedding": [...]}]},
the box in shares of the picture, the embedding of length 1. Nothing is kept: who a face belongs to
is decided by the caller. GET /healthz answers once the models are loaded.
"""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np
import onnxruntime

PORT = 8091
MAX_BODY = 512 * 1024
MAX_FACES = 8
MIN_DETECTION_SCORE = 0.7
# A smaller face carries too little detail to be told apart.
MIN_FACE_PIXELS = 40
FACE_SIDE = 112
# Where eyes, nose and mouth corners belong in the picture the recogniser was trained on.
ALIGNED_POINTS = np.array(
    [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]],
    dtype=np.float32,
)

onnxruntime.disable_telemetry_events()
if "CUDAExecutionProvider" in onnxruntime.get_available_providers():
    onnxruntime.preload_dlls()
# Named one by one: asking for everything available also asks for TensorRT, which is not installed, and
# the session then falls back to the processor for good.
PROVIDERS = [name for name in ("CUDAExecutionProvider", "CPUExecutionProvider") if name in onnxruntime.get_available_providers()]
recognizer = onnxruntime.InferenceSession("recognizer.onnx", providers=PROVIDERS)
print(f"recognising on {recognizer.get_providers()[0]}", flush=True)
detector = cv2.FaceDetectorYN.create("detector.onnx", "", (320, 320), MIN_DETECTION_SCORE)
# One picture at a time: the detector keeps state, and the models already use the whole device.
busy = threading.Lock()


def embed(picture: np.ndarray, points: np.ndarray) -> list[float]:
    transform, _ = cv2.estimateAffinePartial2D(points, ALIGNED_POINTS, method=cv2.LMEDS)
    aligned = cv2.warpAffine(picture, transform, (FACE_SIDE, FACE_SIDE))
    values = (cv2.cvtColor(aligned, cv2.COLOR_BGR2RGB).astype(np.float32) - 127.5) / 127.5
    batch = values.transpose(2, 0, 1)[np.newaxis]
    embedding = recognizer.run(None, {recognizer.get_inputs()[0].name: batch})[0][0]
    return [round(float(value), 6) for value in embedding / np.linalg.norm(embedding)]


def faces_in(picture: np.ndarray) -> list[dict]:
    height, width = picture.shape[:2]
    with busy:
        detector.setInputSize((width, height))
        found = detector.detect(picture)[1]
        # Each row: left, top, width, height, five points, score. Largest faces first.
        rows = sorted([] if found is None else found, key=lambda row: -row[2] * row[3])
        usable = [row for row in rows if min(row[2], row[3]) >= MIN_FACE_PIXELS][:MAX_FACES]
        return [
            {
                "box": [
                    max(0.0, float(row[0]) / width),
                    max(0.0, float(row[1]) / height),
                    min(1.0, float(row[0] + row[2]) / width),
                    min(1.0, float(row[1] + row[3]) / height),
                ],
                "embedding": embed(picture, row[4:14].reshape(5, 2).astype(np.float32)),
            }
            for row in usable
        ]


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/healthz":
            self.answer("text/plain", b"ok")
        else:
            self.send_error(404)

    def do_POST(self) -> None:
        if self.path != "/faces":
            return self.send_error(404)
        picture = self.read_picture()
        if picture is None:
            return self.send_error(400, "Send one JPEG picture")
        self.answer("application/json", json.dumps({"faces": faces_in(picture)}).encode())

    def read_picture(self) -> np.ndarray | None:
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            return None
        return cv2.imdecode(np.frombuffer(self.rfile.read(length), np.uint8), cv2.IMREAD_COLOR)

    def answer(self, content_type: str, body: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass  # nothing about who was looked at belongs in a log


if __name__ == "__main__":
    faces_in(np.zeros((480, 640, 3), np.uint8))
    embed(np.zeros((480, 640, 3), np.uint8), ALIGNED_POINTS.copy())  # loads the graphics card before the first request
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
