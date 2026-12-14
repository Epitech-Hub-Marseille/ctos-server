# Text to speech for the announcements of the server, and speech to text for what devices hear. The models are fetched at build time, so the
# running service needs no network beyond the server that calls it.
FROM python:3.12-slim
WORKDIR /voice
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# "gpu" swaps in the CUDA build of the runtime, about 2 GB more. See docker-compose.gpu.yml in ctOS.
# cuDNN is held at 9.1: newer ones fail with CUDNN_STATUS_EXECUTION_FAILED_CUDART on a Pascal card (GTX 1070).
ARG DEVICE=cpu
RUN if [ "$DEVICE" = gpu ]; then pip uninstall -y onnxruntime && pip install --no-cache-dir "onnxruntime-gpu[cuda,cudnn]==1.23.2" "nvidia-cudnn-cu12==9.1.1.17"; fi
ARG RELEASE=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
ADD --checksum=sha256:7d5df8ecf7d4b1878015a32686053fd0eebe2bc377234608764cc0ef3636a6c5 --chmod=0444 ${RELEASE}/kokoro-v1.0.onnx model.onnx
ADD --checksum=sha256:bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d --chmod=0444 ${RELEASE}/voices-v1.0.bin voices.bin
# The speech to text model (Whisper small, MIT licence), held at one revision.
RUN python -c "from faster_whisper import download_model; download_model('small', output_dir='hearing', revision='536b0662742c02347bc0e980a01041f333bce120')"
COPY speak.py listen.py voices.py ./
USER nobody
EXPOSE 8090
CMD ["python", "speak.py"]
