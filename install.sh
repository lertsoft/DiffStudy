#!/bin/bash
# DiffStudy Binary Installer
# Downloads and installs the correct binary for your OS/Arch from GitHub Releases.

set -e

# Configuration
GITHUB_REPO="lertsoft/DiffStudy" # Default based on local user, change if different!
BINARY_NAME="diffstudy"
INSTALL_DIR="/usr/local/bin"

# Colors
GREEN='\033[0;32m'
BLUE='\033[0;34m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}=== DiffStudy Installer ===${NC}"

# 1. Detect OS & Arch
OS="$(uname -s)"
ARCH="$(uname -m)"
OS_TYPE=""
ARCH_TYPE=""

case "${OS}" in
    Linux*)     OS_TYPE="linux";;
    Darwin*)    OS_TYPE="macos";;
    CYGWIN*|MINGW*|MSYS*) OS_TYPE="windows";;
    *)          echo -e "${RED}Unsupported OS: ${OS}${NC}"; exit 1;;
esac

case "${ARCH}" in
    x86_64)    ARCH_TYPE="x64";;
    arm64|aarch64) ARCH_TYPE="arm64";;
    *)         echo -e "${RED}Unsupported architecture: ${ARCH}${NC}"; exit 1;;
esac

# Construct binary name matching package.json build scripts
# diffstudy-macos-arm64, diffstudy-linux-x64, etc.
SUFFIX="${OS_TYPE}-${ARCH_TYPE}"
if [ "$OS_TYPE" == "windows" ]; then
    SUFFIX="${SUFFIX}.exe"
fi

# Releases published before the DiffLearn -> DiffStudy rename name their assets
# `difflearn-*`. Both are tried so the installer keeps working against an older
# `latest` release instead of failing with a bare 404.
ASSET_CANDIDATES=("diffstudy-${SUFFIX}" "difflearn-${SUFFIX}")

echo -e "🔍 Detected System: ${GREEN}${OS_TYPE} / ${ARCH_TYPE}${NC}"
echo -e "🎯 Target Asset: ${GREEN}${ASSET_CANDIDATES[0]}${NC}"

# 2. Download, trying each known asset name in turn
TMP_FILE="$(mktemp "${TMPDIR:-/tmp}/diffstudy-install.XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT

download() {
    local url="$1"
    if command -v curl &> /dev/null; then
        curl -fsSL -o "$TMP_FILE" "$url"
    elif command -v wget &> /dev/null; then
        wget -q -O "$TMP_FILE" "$url"
    else
        echo -e "${RED}Error: curl or wget required.${NC}"
        exit 1
    fi
}

DOWNLOADED=false
for ASSET in "${ASSET_CANDIDATES[@]}"; do
    DOWNLOAD_URL="https://github.com/${GITHUB_REPO}/releases/latest/download/${ASSET}"
    echo -e "⬇️  Downloading from: ${DOWNLOAD_URL}"
    if download "$DOWNLOAD_URL" && [ -s "$TMP_FILE" ]; then
        DOWNLOADED=true
        break
    fi
    echo -e "${BLUE}Not published under that name, trying the next one...${NC}"
done

if [ "$DOWNLOADED" != true ]; then
    echo -e "${RED}Error: no release asset found for ${SUFFIX}.${NC}"
    echo "Looked for: ${ASSET_CANDIDATES[*]}"
    echo "See https://github.com/${GITHUB_REPO}/releases/latest"
    exit 1
fi

chmod +x "$TMP_FILE"

# 4. Install
echo -e "📦 Installing to ${INSTALL_DIR}..."

# Check write permissions
CAN_WRITE=false
if [ -w "$INSTALL_DIR" ]; then 
    CAN_WRITE=true
elif [ -w "$(dirname "$INSTALL_DIR")" ] && [ ! -e "$INSTALL_DIR" ]; then
    CAN_WRITE=true
fi

if [ "$CAN_WRITE" = true ]; then
    mv "$TMP_FILE" "${INSTALL_DIR}/${BINARY_NAME}"
else
    echo -e "${BLUE}Sudo required to write to ${INSTALL_DIR}${NC}"
    sudo mv "$TMP_FILE" "${INSTALL_DIR}/${BINARY_NAME}"
fi

# 5. Verify
if command -v diffstudy &> /dev/null; then
    echo -e "${GREEN}=== Installation Complete! ===${NC}"
    echo -e "In a git repository, run '${GREEN}diffstudy${NC}' for the terminal dashboard or '${GREEN}diffstudy web${NC}' for the Web UI."
    echo -e "Run '${GREEN}diffstudy config${NC}' to choose an AI provider, or '${GREEN}diffstudy harness install${NC}' to use DiffStudy from your AI app."
else
    echo -e "${RED}Warning: Installed but not in PATH?${NC}"
    echo "Location: ${INSTALL_DIR}/${BINARY_NAME}"
fi
