#!/bin/bash
# Installed as ~/rvc/bin/uvx and put first on PATH for LOCA runs only. LOCA starts pdf-tools-mcp and cli-mcp-server
# with `uvx`, and the MCP stdio client passes servers only PATH among the variables that could carry a setting, so the
# package-date pin (LOCA's last commit, before mcp 2.x broke both servers) has to come in through this wrapper.
exec env UV_EXCLUDE_NEWER="2026-04-29T23:59:59Z" "$HOME/.local/bin/uvx" "$@"
