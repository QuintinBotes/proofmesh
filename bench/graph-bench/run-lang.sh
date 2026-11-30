#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "${1:-}" in
  go) cache=cobra-v1.8.1 ;;
  python) cache=click-8.1.7 ;;
  ruby) cache=sinatra-4.1.1 ;;
  c) cache=cjson-1.7.18 ;;
  rust) cache=indexmap-2.2.6 ;;
  php) cache=slim-4.14.0 ;;
  csharp) cache=mediatr-12.4.1 ;;
  java) cache=javapoet-1.13.0 ;;
  *) cache= ;;
esac
if [ -z "$cache" ] || [ "$#" -gt 3 ]; then
  echo "Usage: sh run-lang.sh go|java|python|ruby|c|rust|php|csharp [cache-directory [results-directory]]" >&2
  exit 2
fi
exec python3 -B "$here/go-truth.py" score "${2:-$HOME/.cache/proofmesh/$cache}" --lang "$1" --out "${3:-$here/out/$1}"
