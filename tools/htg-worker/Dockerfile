FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgomp1 fonts-dejavu-core ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/htg
COPY runtime/requirements.lock /opt/htg/runtime/requirements.lock
RUN pip install --no-cache-dir -r /opt/htg/runtime/requirements.lock
COPY worker.py /opt/htg/worker.py
COPY runtime/scripts /opt/htg/runtime/scripts
COPY runtime/revision.json /opt/htg/runtime/
RUN mkdir -p /opt/htg/runtime/asr-model
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HTG_WORKER_STATE=/state HTG_WORKER_RUNTIME=/opt/htg/runtime HTG_FONT_REGULAR=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf HTG_FONT_BOLD=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
ENTRYPOINT ["python","/opt/htg/worker.py"]
CMD ["run"]

