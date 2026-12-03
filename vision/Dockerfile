FROM python:3.12-slim

# cpu, or gpu for an NVIDIA graphics card (docker-compose.gpu.yml of the console).
ARG DEVICE=cpu

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# The same CUDA versions as the speech service, see voice/Dockerfile.
RUN if [ "$DEVICE" = gpu ]; then \
      pip uninstall -y onnxruntime && \
      pip install --no-cache-dir "onnxruntime-gpu[cuda,cudnn]==1.23.2" "nvidia-cudnn-cu12==9.1.1.17"; \
    fi
# YuNet from OpenCV Zoo (MIT) finds the faces, AuraFace v1 (Apache 2.0) tells them apart. The face
# detector published with AuraFace is for research only and is not used.
ADD --checksum=sha256:8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 \
    https://huggingface.co/opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx \
    detector.onnx
ADD --checksum=sha256:a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60 \
    https://huggingface.co/fal/AuraFace-v1/resolve/af6d057c9b0ec4071d4c49c80e3539258798b609/glintr100.onnx \
    recognizer.onnx
RUN chmod 644 detector.onnx recognizer.onnx
COPY faces.py .
USER nobody
EXPOSE 8091
CMD ["python", "faces.py"]
