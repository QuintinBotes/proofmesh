#!/bin/sh
# Installs the pinned comparators of bench/parity in user space, under $PARITY_TOOLS (default
# ~/.local/share/proofmesh-parity), and never as a dependency of any package here. Needs uv, npm and gh (or curl).
#   Graphify 0.9.108, Serena 2.1.0, aider-chat 0.86.2: uv tool install, with their own tool and bin directories,
#     so a graphify, serena or aider already on PATH is left as it is;
#   scip-typescript 0.3.15: npm, under $PARITY_TOOLS/npm;
#   ast-grep 0.51.1 (MIT), for bench/structure: npm, under $PARITY_TOOLS/npm;
#   the scip CLI 0.10.0: the release binary, checked against its published sha256, into $PARITY_TOOLS/bin.
# Network is needed here only; run.sh runs offline.
set -eu
TOOLS="${PARITY_TOOLS:-$HOME/.local/share/proofmesh-parity}"
mkdir -p "$TOOLS/bin"
export UV_TOOL_DIR="$TOOLS/uv" UV_TOOL_BIN_DIR="$TOOLS/bin"
uv tool install graphifyy==0.9.108
uv tool install --python 3.11 serena-agent==2.1.0
uv tool install --python 3.11 aider-chat==0.86.2
npm install --prefix "$TOOLS/npm" --no-audit --no-fund @sourcegraph/scip-typescript@0.3.15 @ast-grep/cli@0.51.1
# Serena fetches its TypeScript language server once, into its own home, not ~/.serena.
SERENA_HOME="$TOOLS/serena-home" SERENA_USAGE_REPORTING=false "$TOOLS/bin/serena" download-ls-dependencies typescript

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) ASSET=scip-darwin-arm64 ;; Darwin-x86_64) ASSET=scip-darwin-amd64 ;;
  Linux-aarch64 | Linux-arm64) ASSET=scip-linux-arm64 ;; *) ASSET=scip-linux-amd64 ;;
esac
TMP="$(mktemp -d)"
URL="https://github.com/sourcegraph/scip/releases/download/v0.10.0/$ASSET.tar.gz"
curl -fsSL -o "$TMP/$ASSET.tar.gz" "$URL"
curl -fsSL -o "$TMP/$ASSET.tar.gz.sha256" "$URL.sha256"
(cd "$TMP" && shasum -a 256 -c "$ASSET.tar.gz.sha256")
tar -xzf "$TMP/$ASSET.tar.gz" -C "$TMP" scip
install -m 755 "$TMP/scip" "$TOOLS/bin/scip"
rm -rf "$TMP"

# The description-to-code class (#248), local models only, neither needs a key or a service:
#   code-graph-rag 0.7.129 (MIT, Python 3.12) with its `semantic` extra (torch, transformers, sqlite-vec), and its UniXcoder model
#     (microsoft/unixcoder-base at the pinned revision, fetched once into $TOOLS/hf-home; the run is then offline);
#   Codebase-Memory 0.12.1 (MIT), the release binary, checked against its published sha256; its Nomic embeddings are inside the binary.
uv tool install --python 3.12 "code-graph-rag[treesitter-full,semantic]==0.7.129"
HF_HOME="$TOOLS/hf-home" "$TOOLS/uv/code-graph-rag/bin/python" -c \
  "from huggingface_hub import snapshot_download; snapshot_download('microsoft/unixcoder-base', revision='5604afdc964f6c53782a6813140ade5216b99006')"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) CBM=codebase-memory-mcp-darwin-arm64.tar.gz ;; Darwin-x86_64) CBM=codebase-memory-mcp-darwin-amd64.tar.gz ;;
  Linux-aarch64 | Linux-arm64) CBM=codebase-memory-mcp-linux-arm64.tar.gz ;; *) CBM=codebase-memory-mcp-linux-amd64.tar.gz ;;
esac
TMP="$(mktemp -d)"
CBM_URL="https://github.com/DeusData/codebase-memory-mcp/releases/download/v0.12.1"
curl -fsSL -o "$TMP/$CBM" "$CBM_URL/$CBM"
curl -fsSL -o "$TMP/checksums.txt" "$CBM_URL/checksums.txt"
(cd "$TMP" && grep " $CBM\$" checksums.txt | shasum -a 256 -c -)
tar -xzf "$TMP/$CBM" -C "$TMP" codebase-memory-mcp
install -m 755 "$TMP/codebase-memory-mcp" "$TOOLS/bin/codebase-memory-mcp"
rm -rf "$TMP"
echo "installed under $TOOLS; run.sh puts $TOOLS/bin and $TOOLS/npm/node_modules/.bin first on its PATH"
