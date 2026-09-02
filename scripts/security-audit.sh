#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

fail_pattern() {
  local label="$1"
  local pattern="$2"
  shift 2
  if rg -n --hidden --glob '*.{ts,tsx,js,mjs,py,toml,json,sh}' --glob '!node_modules/**' --glob '!**/.venv/**' --glob '!.next/**' --glob '!dist/**' --glob '!.git/**' --glob '!package-lock.json' --glob '!scripts/security-audit.sh' "$@" "$pattern" .; then
    echo "security audit failed: ${label}" >&2
    exit 1
  fi
}

fail_pattern "credential-like literals" '(AKIA[0-9A-Z]{16}|sk_live_[A-Za-z0-9]{16,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)'
fail_pattern "wildcard CORS" 'Access-Control-Allow-Origin[^\n]*\*'
fail_pattern "unsafe React HTML injection" 'dangerouslySetInnerHTML'
fail_pattern "Python shell execution" 'shell\s*=\s*True'
# Match bare dynamic-code builtins without flagging safe APIs such as
# PyTorch's model.eval() inference-mode switch.
fail_pattern "dynamic eval/exec" '(^|[^A-Za-z0-9_.])(eval|exec)\('
fail_pattern "mutable production container tag" '^[[:space:]]*[^#]*(image|runtime_image)[^#]*:(latest|main|master)(["[:space:]]|$)' --glob '!tests/**' --glob '!**/tests/**'

npm audit --omit=dev --audit-level=high
echo "Verico static security gates passed."
