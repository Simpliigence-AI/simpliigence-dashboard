# ADLC deep dive worker for the Delivery Cockpit (Render background worker).
# The ADLC engine is not copied into this image: it is fetched from its own repository when the
# worker starts (entrypoint.sh), with a read-only token, so this repository never holds it.
FROM python:3.12-slim
# Node and the Claude Code CLI: the engine's developer agent runs it (file tools only) to build a
# support ticket's fix in an isolated copy of the code. The Salesforce CLI: the production steps of a
# support ticket on an account with a saved production login (no production repo).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates nodejs npm \
    && rm -rf /var/lib/apt/lists/* && pip install --no-cache-dir uv \
    && npm install -g @anthropic-ai/claude-code @salesforce/cli && npm cache clean --force
WORKDIR /app
COPY worker.py drift.py entrypoint.sh ./
COPY github ./github
RUN chmod +x entrypoint.sh
ENV PYTHONUNBUFFERED=1 ADLC_HOME=/data/adlc CODE_DIR=/data/code
CMD ["/app/entrypoint.sh"]
