#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "${1:-}" != go ] || [ "$#" -gt 3 ]; then
  echo "Usage: sh run-lang.sh go [cache-directory [results-directory]]" >&2
  exit 2
fi
exec python3 -B "$here/go-truth.py" score "${2:-$HOME/.cache/proofmesh/cobra-v1.8.1}" --out "${3:-$here/out/go}"
