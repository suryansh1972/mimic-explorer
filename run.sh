#!/bin/sh
# Start the MIMIC patient explorer on http://127.0.0.1:8766 (builds the index on first run, ~2-3 min).
cd "$(dirname "$0")"
PY="${PYTHON:-/Users/suryanshshivaprasad/Documents/HDX/semgen/.worktrees/semantic-generalization/.venv/bin/python}"
[ -x "$PY" ] || PY=python3
exec "$PY" server.py "$@"
