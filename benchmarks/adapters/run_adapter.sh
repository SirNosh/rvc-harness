#!/bin/bash
# Entry point of the benchmark adapters; the harness launches it from Windows, with no shell in between:
#   wsl.exe -d Ubuntu -- bash <this script> <loca|ptc> <task|serve> --task <id> [--episode <id> --out <dir>]
# Selects the benchmark's venv, environment and working directory, then execs loca_server.py or ptc_server.py.
# No bytecode is written, so neither this directory nor the benchmark clones change.
set -eu
ADAPTERS="$(cd "$(dirname "$0")" && pwd)"
export PYTHONDONTWRITEBYTECODE=1
BENCH=$1
shift
case "$BENCH" in
  loca)
    source "$ADAPTERS/../explore/loca_env.sh" >&2
    cd "$HOME/rvc/loca-bench"
    exec python "$ADAPTERS/loca_server.py" "$@" ;;
  ptc)
    cd "${RVC_PTC_DIR:-$ADAPTERS/../../i-ptc}"
    exec "$HOME/rvc/ptc-venv/bin/python" "$ADAPTERS/ptc_server.py" "$@" ;;
  *)
    echo "unknown benchmark: $BENCH (expected loca or ptc)" >&2
    exit 2 ;;
esac
