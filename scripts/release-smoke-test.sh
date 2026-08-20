#!/bin/bash
# Verify that the release assets `install.sh` asks for actually exist.
#
# The URL is rebuilt here exactly as the installer builds it, for every
# supported platform, so a rename or a missing upload fails in CI instead of
# failing on a user's first install.

set -uo pipefail

GITHUB_REPO="${GITHUB_REPO:-lertsoft/DiffStudy}"
RELEASE="${RELEASE:-latest}"

GREEN='\033[0;32m'
RED='\033[0;31m'
NC='\033[0m'

if [ "$RELEASE" = "latest" ]; then
    BASE_URL="https://github.com/${GITHUB_REPO}/releases/latest/download"
else
    BASE_URL="https://github.com/${GITHUB_REPO}/releases/download/${RELEASE}"
fi

PLATFORMS=(
    "macos-arm64"
    "macos-x64"
    "linux-x64"
    "linux-arm64"
    "windows-x64.exe"
)

# Same candidate order as install.sh: the current name first, then the
# pre-rename name that older releases still use.
PREFIXES=("diffstudy" "difflearn")

failures=0

for platform in "${PLATFORMS[@]}"; do
    found=""
    for prefix in "${PREFIXES[@]}"; do
        url="${BASE_URL}/${prefix}-${platform}"
        code="$(curl -sSL -o /dev/null -w '%{http_code}' "$url")"
        if [ "$code" = "200" ]; then
            found="${prefix}-${platform}"
            break
        fi
    done

    if [ -n "$found" ]; then
        echo -e "${GREEN}ok${NC}   ${platform} -> ${found}"
    else
        echo -e "${RED}FAIL${NC} ${platform}: none of ${PREFIXES[*]} resolved"
        failures=$((failures + 1))
    fi
done

if [ "$failures" -gt 0 ]; then
    echo -e "${RED}${failures} platform(s) have no downloadable asset in ${RELEASE}.${NC}"
    exit 1
fi

echo -e "${GREEN}All platforms have a downloadable asset in ${RELEASE}.${NC}"
