# The bug-risk model service. Only the server talks to it.
FROM python:3.13-slim
# LightGBM computes with OpenMP.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# The code and the model. .dockerignore leaves out the rest.
COPY . .
RUN test -f model/model.json || { echo "ml/model/model.json is missing: there is no saved model, so this image cannot be built." >&2; exit 1; }
RUN useradd --system --no-create-home model
USER model
ENV PYTHONDONTWRITEBYTECODE=1
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
CMD ["uvicorn", "devmind_ml.service:app", "--host", "0.0.0.0", "--port", "8000"]
