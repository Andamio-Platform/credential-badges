#!/usr/bin/env bash
# Verify a signed Andamio credential with spruceid/ssi, independently of the
# repo's own signing stack. Exit 0 only on a valid proof.
#
# Needs: rustup + cargo (https://rustup.rs). The issuer's did:web must be live.
# Usage: ./run.sh <credential.json>
set -euo pipefail

if [ $# -ne 1 ]; then
  echo "usage: $0 <credential.json>" >&2
  exit 2
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v cargo >/dev/null 2>&1; then
  echo "BLOCKED: cargo not found — install rustup+cargo (https://rustup.rs), then re-run." >&2
  exit 3
fi

echo "# spruce (spruceid/ssi) verify — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "credential: $1"
echo
cargo run --quiet --bin spruce-verify --manifest-path "$here/Cargo.toml" -- "$1"
