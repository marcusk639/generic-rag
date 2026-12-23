# Layer 1.5 content scanner: Ollama with the scan model baked in, so the
# container never reaches the internet at runtime.
# Base pinned to the linux/amd64 manifest of ollama/ollama 0.40.23.
FROM ollama/ollama:0.40.23@sha256:c7ac3df24a7e3ff8a3c96a9c6cfd421767883abd3a6425138b694d921d55bc13

ARG SCAN_MODEL=llama3.2:3b

# `pkill` is not guaranteed in the base image, so stop the server with `kill $!`.
RUN ollama serve & \
    ready=1; \
    for _ in $(seq 60); do ollama list >/dev/null 2>&1 && ready=0 && break; sleep 1; done; \
    if [ "$ready" -ne 0 ]; then echo "ollama serve did not become ready" >&2; exit 1; fi; \
    ollama pull "${SCAN_MODEL}"; \
    status=$?; \
    kill $!; \
    wait $! 2>/dev/null; \
    exit $status

ENV OLLAMA_HOST=0.0.0.0:11434
