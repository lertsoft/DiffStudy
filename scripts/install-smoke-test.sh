#!/bin/bash
# Follow the README's manual installation instructions in a throwaway directory
# and confirm the linked `diffstudy` executable runs.
#
# This exists because the documented `bun link` step depends on a root `bin`
# entry that is easy to drop during a refactor, and nothing else would notice.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'

if ! command -v bun &> /dev/null; then
    echo -e "${RED}bun is required.${NC}"
    exit 1
fi

# `bun link` writes into the shared global link directory, so the link is always
# removed again even when the version check fails.
cleanup() {
    (cd "$REPO_ROOT" && bun unlink &> /dev/null) || true
}
trap cleanup EXIT

cd "$REPO_ROOT"
bun install --frozen-lockfile
bun link

WORK_DIR="$(mktemp -d)"
trap 'cleanup; rm -rf "$WORK_DIR"' EXIT

# Run from an unrelated directory so a stale relative path cannot make this pass.
cd "$WORK_DIR"
VERSION="$(bun x --bun diffstudy --version 2>&1 | tail -n 1)"

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then
    echo -e "${RED}FAIL: 'diffstudy --version' printed: ${VERSION}${NC}"
    exit 1
fi

echo -e "${GREEN}ok   diffstudy --version -> ${VERSION}${NC}"
