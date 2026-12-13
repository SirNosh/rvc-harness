#!/bin/bash
# Environment for running LOCA-bench in WSL from ~/rvc/loca-bench without touching its files:
# - ~/rvc/bin first: its `uvx` pins uvx servers to LOCA's last commit date (see uvx_pinned.sh);
# - the LOCA venv and uv on PATH. mcp_convert's servers are pinned by its uv.lock (loca_pin_mcp.sh).
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$HOME/rvc/bin"
cmp -s "$DIR/uvx_pinned.sh" "$HOME/rvc/bin/uvx" || install -m 755 "$DIR/uvx_pinned.sh" "$HOME/rvc/bin/uvx"
export PATH="$HOME/rvc/bin:$HOME/rvc/loca-venv/bin:$HOME/.local/bin:$PATH"
