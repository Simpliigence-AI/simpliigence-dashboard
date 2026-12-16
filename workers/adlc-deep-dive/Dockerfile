# ADLC deep dive worker for the Delivery Cockpit (Render background worker).
# The ADLC engine is not copied into this image: it is fetched from its own repository when the
# worker starts (entrypoint.sh), with a read-only token, so this repository never holds it.
FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/* && pip install --no-cache-dir uv
WORKDIR /app
COPY worker.py entrypoint.sh ./
RUN chmod +x entrypoint.sh
ENV PYTHONUNBUFFERED=1 ADLC_HOME=/data/adlc CODE_DIR=/data/code
CMD ["/app/entrypoint.sh"]
