#!/usr/bin/env bash
# Smoke test for the athena-brain stdio MCP server: build, index a throwaway vault, and
# drive initialize / tools/list / tools/call over stdin.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cargo build --manifest-path "$ROOT/src-tauri/Cargo.toml" --bin athena-brain

BIN="$ROOT/src-tauri/target/debug/athena-brain"
VAULT="$(mktemp -d "${TMPDIR:-/tmp}/athena-brain-smoke.XXXXXX")"
trap 'rm -rf "$VAULT"' EXIT

mkdir -p "$VAULT/hermes-context/decisoes"
cat > "$VAULT/hermes-context/decisoes/2026-05-01_vps.md" <<'EOF'
---
tipo: decisao
---
# Decisão: VPS dedicada

Mover o Hermes para a VPS dedicada. Ver [[Hermes]].

## Consequências

Isolamento melhor.
EOF
cat > "$VAULT/hermes-context/Hermes.md" <<'EOF'
# Hermes

Plataforma multi-tenant de agentes.
EOF

OUT="$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"brain_search","arguments":{"query":"decisao vps"}}}' \
  | "$BIN" serve --vault "$VAULT" --db "$VAULT/.brain/index.sqlite" 2>/dev/null)"

echo "$OUT"

for tool in brain_search brain_read brain_note_info brain_links brain_project_brief brain_recent brain_patch brain_create brain_stats; do
  echo "$OUT" | grep -q "\"name\":\"$tool\"" || { echo "missing tool $tool" >&2; exit 1; }
done
echo "$OUT" | grep -q '"athena-brain"' || { echo "missing serverInfo" >&2; exit 1; }
echo "$OUT" | grep -q '2026-05-01_vps.md' || { echo "search returned no hit" >&2; exit 1; }

echo "smoke-brain: OK"
