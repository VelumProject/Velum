#!/usr/bin/env bash
# Free, self-hosted model for Velum: Ollama on 127.0.0.1:11434 (OpenAI-compatible /v1), CPU only.
# Model: Qwen2.5 1.5B Instruct (Apache-2.0), small enough for 2 vCPU / 4 GB RAM.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
VER=v0.40.19
MODEL=qwen2.5:1.5b
EMBED_MODEL=nomic-embed-text

command -v zstd >/dev/null || apt-get install -y -qq zstd >/dev/null
mkdir -p /opt/ollama
if [ ! -x /opt/ollama/bin/ollama ]; then
  # GPU libraries are skipped: this host has no GPU
  curl -sSL "https://github.com/ollama/ollama/releases/download/$VER/ollama-linux-amd64.tar.zst" \
    | zstd -dc | tar -x -C /opt/ollama --exclude='lib/ollama/cuda_*' --exclude='lib/ollama/rocm*' --exclude='lib/ollama/vulkan*'
fi
/opt/ollama/bin/ollama --version 2>/dev/null | tail -1 || true

id ollama >/dev/null 2>&1 || useradd --system --home /var/lib/ollama --create-home --shell /usr/sbin/nologin ollama
cat > /etc/systemd/system/ollama.service <<'UNIT'
[Unit]
Description=Ollama (local LLM for Velum, 127.0.0.1:11434)
After=network.target

[Service]
User=ollama
Group=ollama
Environment=HOME=/var/lib/ollama
Environment=OLLAMA_HOST=127.0.0.1:11434
Environment=OLLAMA_NUM_PARALLEL=1
Environment=OLLAMA_MAX_LOADED_MODELS=2
Environment=OLLAMA_KEEP_ALIVE=24h
Environment=OLLAMA_CONTEXT_LENGTH=4096
ExecStart=/opt/ollama/bin/ollama serve
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable ollama >/dev/null 2>&1
systemctl restart ollama
for _ in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:11434/ && break; sleep 1; done

for m in "$MODEL" "$EMBED_MODEL"; do sudo -u ollama HOME=/var/lib/ollama OLLAMA_HOST=127.0.0.1:11434 /opt/ollama/bin/ollama pull "$m" 2>&1 | tail -1; done
curl -s http://127.0.0.1:11434/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"'"$MODEL"'","messages":[{"role":"user","content":"Say hello in five words."}],"max_tokens":30}' | head -c 500
echo
