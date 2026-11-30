#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "${1:-}" in
  go) cache=cobra-v1.8.1 ;;
  java) cache=javapoet-1.13.0 ;;
  *) cache= ;;
esac
if [ -z "$cache" ] || [ "$#" -gt 3 ]; then
  echo "Usage: sh run-lang.sh go|java [cache-directory [results-directory]]" >&2
  exit 2
fi
exec python3 -B "$here/go-truth.py" score "${2:-$HOME/.cache/proofmesh/$cache}" --lang "$1" --out "${3:-$here/out/$1}"
