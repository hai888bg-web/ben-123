FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/htg
COPY requirements.lock .
RUN pip install --no-cache-dir -r requirements.lock
COPY worker_dispatch.py workflow.py bridge_worker.py publisher_bridge.py scope_registry.py asset_admission.py wake_outbox.py ./
ENV HTG_PIPELINE_ROOT=/var/lib/htg HTG_RUNTIME_DIR=/var/lib/htg/runtime HTG_WORKER_PYTHON=/usr/local/bin/python
CMD ["python","/opt/htg/workflow.py","watch"]
