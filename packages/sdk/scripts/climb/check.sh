#!/usr/bin/env bash
# Locked check for the secrets-never-leak climb. Fails closed: anything other than a clean run
# that ends in a SCORE line prints a score worse than any real one.
set -uo pipefail
seed="${1:-1}"
cases="${2:-20000}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "${TMPDIR:?}"
out="$(mktemp "${TMPDIR:?}/redact-fuzz.XXXXXX")" || { echo "SCORE 1000000000"; exit 1; }
trap 'rm -f "${out:?}"' EXIT
timeout 900s bun "$here/redact-fuzz.ts" --seed "$seed" --cases "$cases" >"$out" 2>&1
code=$?
last="$(tail -n 1 "$out")"
grep -v '^SCORE ' "$out" | tail -n 60
if [ "$code" -ne 0 ] || ! [[ "$last" =~ ^SCORE\ [0-9]+$ ]]; then
  echo "check failed: exit $code, last line: ${last:0:120}"
  echo "SCORE 1000000000"
  exit 1
fi
echo "$last"
