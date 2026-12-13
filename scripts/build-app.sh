#!/bin/bash
# Zgradi Resolume Timeline.app iz te izvorne kode na uporabnikovem Macu in ga namesti.
#
# Zakaj lokalno: brez Apple Developer ID bi Gatekeeper prenesen .dmg blokiral. App, zgrajen na
# lastnem Macu, nima atributa karantene, zato se odpre brez opozorila. Podpis je ad hoc.
#
# Koraki: preverjanje predpogojev, npm ci (lockfile), CoreAudio pomočnik za LTC (Swift, arhitektura
# tega Maca), electron-vite build, electron-builder --mac dir (brez dmg, brez notarizacije),
# kopija v /Applications (ali ~/Applications). Skripto lahko poženeš znova po `git pull`.
#
#   scripts/build-app.sh [--install-dir DIR] [--no-install] [--yes]
#
# Okolje (enako kot zastavice):
#   TL_INSTALL_DIR=DIR   namesti v DIR namesto v /Applications ali ~/Applications (npr. za test)
#   TL_NO_INSTALL=1      samo zgradi, app ostane v dist/
#   TL_ASSUME_YES=1      obstoječo kopijo zamenja brez vprašanja (stara gre v Koš)

set -Eeuo pipefail

# Najnižje različice. Node: Electron 45 in @electron/get zahtevata >= 22.12.0 (engines v
# package.json). macOS: LSMinimumSystemVersion v Electron.app za Electron 45 je 13.0.
MIN_NODE="22.12.0"
MIN_NPM="10.0.0"
MIN_MACOS="13.0"
MIN_FREE_GB=3        # node_modules ~0,7 GB, predpomnilnik Electrona ~0,2 GB, dist ~0,3 GB, rezerva
MIN_FREE_INSTALL_GB=1

# ---------- izpis ----------
if [ -t 1 ]; then
  BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RESET=$'\033[0m'
else
  BOLD=""; RED=""; GREEN=""; YELLOW=""; RESET=""
fi
step() { printf '\n%s==> %s%s\n' "$BOLD" "$1" "$RESET"; }
ok()   { printf '    %sok%s  %s\n' "$GREEN" "$RESET" "$1"; }
warn() { printf '    %swarning:%s %s\n' "$YELLOW" "$RESET" "$1"; }
die()  {
  printf '\n%sERROR:%s %s\n' "$RED$BOLD" "$RESET" "$1" >&2
  shift
  # Ostali argumenti so vrstice z navodili, kako napako odpraviti
  for line in "$@"; do printf '       %s\n' "$line" >&2; done
  exit 1
}

CURRENT_STEP="start"
on_error() {
  local code=$?
  printf '\n%sERROR:%s the step "%s" failed (exit code %s, line %s).\n' "$RED$BOLD" "$RESET" "$CURRENT_STEP" "$code" "$1" >&2
  printf '       Scroll up for the first error message. Fix it and run this script again.\n' >&2
  exit "$code"
}
trap 'on_error $LINENO' ERR

# Začasna kopija pri namestitvi: ob napaki ali prekinitvi jo pospravimo (samo to pot, ki smo jo ustvarili)
STAGING=""
cleanup() {
  if [ -n "$STAGING" ] && [ -d "$STAGING" ] && [[ "$STAGING" == *".partial-"* ]]; then
    rm -rf -- "$STAGING"
  fi
}
trap cleanup EXIT

# Vprašanje da / ne prek terminala; brez terminala vrne "ne"
ask_yes() {
  local prompt="$1" answer=""
  if [ "${TL_ASSUME_YES:-0}" = "1" ]; then return 0; fi
  if { exec 3</dev/tty; } 2>/dev/null; then
    printf '%s [y/N] ' "$prompt" > /dev/tty
    read -r answer <&3 || answer=""
    exec 3<&-
  else
    return 1
  fi
  [[ "$answer" =~ ^[YyDd] ]]
}

# a >= b za različice x.y.z
version_ge() {
  local IFS=.
  local -a a=($1) b=($2)
  local i x y
  for i in 0 1 2; do
    x="${a[i]:-0}"; y="${b[i]:-0}"
    x="${x//[!0-9]/}"; y="${y//[!0-9]/}"
    x="${x:-0}"; y="${y:-0}"
    if ((10#$x > 10#$y)); then return 0; fi
    if ((10#$x < 10#$y)); then return 1; fi
  done
  return 0
}

free_gb() {
  local kb
  kb=$(df -Pk "$1" | awk 'NR==2 {print $4}')
  echo $((kb / 1024 / 1024))
}

usage() {
  cat <<'EOF'
Build Resolume Timeline.app from this source folder and install it.

Usage: scripts/build-app.sh [--install-dir DIR] [--no-install] [--yes]

  --install-dir DIR  install into DIR instead of /Applications (or ~/Applications)
  --no-install       only build; the app stays in dist/
  --yes, -y          replace an installed copy without asking (the old one goes to the Trash)

The same as environment variables: TL_INSTALL_DIR=DIR, TL_NO_INSTALL=1, TL_ASSUME_YES=1.
Run it again after `git pull` to update the app.
EOF
}

# Ali teče app s to potjo (proces, čigar ukaz se začne s potjo do Contents/MacOS)
app_running() {
  ps -axo command= | awk -v p="$1/Contents/MacOS/" 'index($0, p) == 1 { f = 1 } END { exit !f }'
}

# ---------- argumenti ----------
INSTALL_DIR="${TL_INSTALL_DIR:-}"
NO_INSTALL="${TL_NO_INSTALL:-0}"
while [ $# -gt 0 ]; do
  case "$1" in
    --install-dir) [ $# -ge 2 ] || die "--install-dir needs a folder"; INSTALL_DIR="$2"; shift 2 ;;
    --no-install) NO_INSTALL=1; shift ;;
    --yes|-y) TL_ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" "Run: scripts/build-app.sh --help" ;;
  esac
done

# Relativno mapo za namestitev razrešimo glede na mapo, iz katere je bila skripta poklicana (pred cd)
if [ -n "$INSTALL_DIR" ]; then
  case "$INSTALL_DIR" in
    "~") INSTALL_DIR="$HOME" ;;
    "~/"*) INSTALL_DIR="$HOME/${INSTALL_DIR#"~/"}" ;;
    /*) ;;
    *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;;
  esac
fi

# Koren repozitorija = mapa nad scripts/, ne glede na to, od kod skripto poženeš
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$REPO_DIR"
START_SECONDS=$SECONDS

printf '%sResolume Timeline: build the app from source%s\n' "$BOLD" "$RESET"
printf 'Source folder: %s\n' "$REPO_DIR"

# ---------- predpogoji ----------
CURRENT_STEP="check prerequisites"
step "Checking prerequisites"

[ "$(id -u)" -ne 0 ] || die "Do not run this script with sudo or as root." \
  "Run it as your normal user; it installs into /Applications or ~/Applications by itself."

[ "$(uname -s)" = "Darwin" ] || die "This app is for macOS only."

[ -f package.json ] && [ -f package-lock.json ] && [ -f native/ltc-capture.swift ] || die \
  "This does not look like the Resolume Timeline source folder: $REPO_DIR" \
  "Download the whole repository (git clone or GitHub > Code > Download ZIP) and run the script from it."

MACOS_VERSION="$(sw_vers -productVersion)"
version_ge "$MACOS_VERSION" "$MIN_MACOS" || die "macOS $MACOS_VERSION is too old; the app needs macOS $MIN_MACOS (Ventura) or newer." \
  "Update macOS in System Settings > General > Software Update."
ok "macOS $MACOS_VERSION"

# Arhitektura strojne opreme, ne procesa: pod Rosetto uname -m pove x86_64 tudi na Apple silicon
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then
  ARCH="arm64"; SWIFT_ARCH="arm64"
else
  ARCH="x64"; SWIFT_ARCH="x86_64"
  warn "Intel Mac: the build should work, but the app is mainly tested on Apple silicon."
fi
ok "architecture $SWIFT_ARCH"

# Homebrew in /usr/local nista vedno na PATH, ko Terminal zažene .command
for extra in /opt/homebrew/bin /usr/local/bin; do
  if [ -d "$extra" ] && [[ ":$PATH:" != *":$extra:"* ]]; then PATH="$PATH:$extra"; fi
done
export PATH

# Xcode Command Line Tools: swiftc za pomočnika ltc-capture, codesign
if ! xcode-select -p >/dev/null 2>&1; then
  die "The Xcode Command Line Tools are not installed (needed for the Swift compiler and codesign)." \
    "Install them:  xcode-select --install" \
    "A window opens; click Install, wait until it finishes, then run this script again."
fi
if ! SWIFTC="$(xcrun --find swiftc 2>/dev/null)"; then
  die "The Swift compiler (swiftc) was not found in the Xcode Command Line Tools." \
    "Install or repair them:  xcode-select --install" \
    "If Xcode is installed, select it:  sudo xcode-select -s /Applications/Xcode.app"
fi
if ! SWIFT_VERSION_OUT="$(xcrun swiftc --version 2>&1)"; then
  if [[ "$SWIFT_VERSION_OUT" == *icense* ]]; then
    die "The Xcode license has not been accepted yet." "Accept it:  sudo xcodebuild -license accept"
  fi
  die "swiftc does not run:" "$SWIFT_VERSION_OUT" \
    "Reinstall the Command Line Tools:  xcode-select --install  (or update them in Software Update)."
fi
command -v codesign >/dev/null || die "codesign was not found." "Install the Command Line Tools:  xcode-select --install"
ok "Command Line Tools ($(xcode-select -p)), $(printf '%s' "$SWIFT_VERSION_OUT" | grep -o 'Swift version [0-9.]*' | head -1)"

# Node.js in npm
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  hint_nvm=()
  if [ -s "$HOME/.nvm/nvm.sh" ]; then hint_nvm=("nvm is installed: in this folder run  nvm install  (it reads .nvmrc)"); fi
  die "Node.js (with npm) was not found." \
    "Install Node.js $MIN_NODE or newer (the LTS version from https://nodejs.org)," \
    "or with Homebrew:  brew install node" "${hint_nvm[@]+"${hint_nvm[@]}"}" \
    "Then open a new Terminal window and run this script again."
fi
NODE_VERSION="$(node -p 'process.versions.node')"
version_ge "$NODE_VERSION" "$MIN_NODE" || die "Node.js $NODE_VERSION is too old; the build needs $MIN_NODE or newer (Electron 45)." \
  "Update it: the LTS installer from https://nodejs.org, or  brew upgrade node," \
  "or with nvm:  nvm install  (in this folder, it reads .nvmrc)."
NPM_VERSION="$(npm --version)"
version_ge "$NPM_VERSION" "$MIN_NPM" || die "npm $NPM_VERSION is too old; the build needs npm $MIN_NPM or newer." \
  "Update it:  npm install -g npm@latest  (or update Node.js, which brings a newer npm)."
ok "Node.js $NODE_VERSION, npm $NPM_VERSION"

# Prostor na disku
FREE_REPO_GB="$(free_gb "$REPO_DIR")"
[ "$FREE_REPO_GB" -ge "$MIN_FREE_GB" ] || die "Only $FREE_REPO_GB GB free on the disk with $REPO_DIR; the build needs about $MIN_FREE_GB GB." \
  "Free some space (empty the Trash, delete large files) and run this script again."
ok "$FREE_REPO_GB GB free"

# Cilj namestitve: TL_INSTALL_DIR, sicer /Applications, če je zapisljiv, sicer ~/Applications
CUSTOM_INSTALL_DIR=0
if [ "$NO_INSTALL" != "1" ]; then
  if [ -n "$INSTALL_DIR" ]; then
    CUSTOM_INSTALL_DIR=1
    mkdir -p -- "$INSTALL_DIR"
    INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd -P)"
  elif [ -w /Applications ]; then
    INSTALL_DIR="/Applications"
  else
    INSTALL_DIR="$HOME/Applications"
    mkdir -p -- "$INSTALL_DIR"
  fi
  [ -w "$INSTALL_DIR" ] || die "Cannot write to $INSTALL_DIR." "Choose another folder:  scripts/build-app.sh --install-dir \"\$HOME/Applications\""
  FREE_INSTALL_GB="$(free_gb "$INSTALL_DIR")"
  [ "$FREE_INSTALL_GB" -ge "$MIN_FREE_INSTALL_GB" ] || die "Only $FREE_INSTALL_GB GB free for $INSTALL_DIR; the app needs about $MIN_FREE_INSTALL_GB GB." \
    "Free some space and run this script again."
  ok "install folder: $INSTALL_DIR"
fi

PRODUCT="$(node -p 'require("./package.json").productName')"
[ -n "$PRODUCT" ] && [ "$PRODUCT" != "undefined" ] || die "package.json has no productName."

# ---------- odvisnosti ----------
CURRENT_STEP="npm ci"
step "Installing dependencies (npm ci, exactly as in package-lock.json)"
# npm ci vsakič začne s čistim node_modules: po git pull ni ostankov starih paketov.
# postinstall prenese Electron (~100 MB) v ~/Library/Caches/electron, ko ga tam še ni.
if ! npm ci --no-audit --no-fund; then
  die "npm ci failed." \
    "Check the internet connection (npm downloads packages and Electron), then run this script again." \
    "If package-lock.json was changed by hand, restore it:  git checkout package-lock.json"
fi
ok "dependencies installed"

# ---------- pomočnik LTC ----------
CURRENT_STEP="build the LTC helper (swiftc)"
step "Building the LTC audio input helper (Swift, $SWIFT_ARCH)"
mkdir -p build/native
rm -f build/native/ltc-capture
# Najnižji macOS pomočnika je enak kot za app
if ! xcrun swiftc -O -target "${SWIFT_ARCH}-apple-macos${MIN_MACOS}" native/ltc-capture.swift -o build/native/ltc-capture; then
  die "swiftc could not build native/ltc-capture.swift." \
    "This usually means the Command Line Tools do not match macOS (e.g. after a macOS update)." \
    "Update them in System Settings > General > Software Update, or reinstall:  xcode-select --install"
fi
[ -x build/native/ltc-capture ] || die "The helper build/native/ltc-capture was not created."
ok "build/native/ltc-capture ($(lipo -archs build/native/ltc-capture))"

# ---------- JavaScript ----------
CURRENT_STEP="electron-vite build"
step "Building the app code (electron-vite build)"
npm run build
ok "out/ built"

# ---------- paket .app ----------
CURRENT_STEP="electron-builder"
step "Packaging $PRODUCT.app (electron-builder, $ARCH, ad hoc signed)"
# Brez Developer ID: electron-builder naj ne išče identitete in ne podpisuje (mac.identity je null),
# build/after-pack.cjs podpiše app ad hoc. Spremenljivke za podpis in notarizacijo iz okolja izklopimo.
export CSC_IDENTITY_AUTO_DISCOVERY=false
unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME CSC_INSTALLER_LINK CSC_INSTALLER_KEY_PASSWORD \
  APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER \
  APPLE_KEYCHAIN APPLE_KEYCHAIN_PROFILE 2>/dev/null || true
# Stari izhod pospravimo, da starega appa ne bi imeli za novega (samo mape dist/mac*, ki jih dela electron-builder)
for old in dist/mac dist/mac-arm64 dist/mac-universal; do
  if [ -d "$old" ]; then rm -rf -- "$old"; fi
done
npx --no-install electron-builder --mac dir "--$ARCH" --publish never

if [ "$ARCH" = "arm64" ]; then OUT_DIR="dist/mac-arm64"; else OUT_DIR="dist/mac"; fi
BUILT_APP="$REPO_DIR/$OUT_DIR/$PRODUCT.app"
[ -d "$BUILT_APP" ] || die "electron-builder finished, but $BUILT_APP is missing."

# ---------- preverjanje ----------
CURRENT_STEP="check the app"
step "Checking the app"
PLIST="$BUILT_APP/Contents/Info.plist"
MIC_TEXT="$(/usr/libexec/PlistBuddy -c 'Print :NSMicrophoneUsageDescription' "$PLIST" 2>/dev/null || true)"
[ -n "$MIC_TEXT" ] || die "Info.plist has no NSMicrophoneUsageDescription: macOS would block the LTC audio input." \
  "Check build.mac.extendInfo in package.json."
ok "microphone usage text: $MIC_TEXT"
HELPER="$BUILT_APP/Contents/MacOS/ltc-capture"
[ -x "$HELPER" ] || die "The LTC helper is missing in the app: $HELPER" "Check build.extraFiles in package.json."
ok "LTC helper inside the app"
MAIN_BIN="$BUILT_APP/Contents/MacOS/$PRODUCT"
APP_ARCHS="$(lipo -archs "$MAIN_BIN")"
[[ " $APP_ARCHS " == *" $SWIFT_ARCH "* ]] || die "The app is built for '$APP_ARCHS', this Mac is $SWIFT_ARCH."
ok "architecture: $APP_ARCHS"
if ! codesign --verify --deep --strict "$BUILT_APP"; then
  die "The app signature is not valid." "Run the script again; if it keeps failing, report the output above."
fi
ok "signature valid (ad hoc)"
APP_SIZE="$(du -sh "$BUILT_APP" | awk '{print $1}')"

# ---------- namestitev ----------
if [ "$NO_INSTALL" = "1" ]; then
  printf '\n%sBuilt:%s %s (%s, %s min)\n' "$GREEN$BOLD" "$RESET" "$BUILT_APP" "$APP_SIZE" "$(( (SECONDS - START_SECONDS + 30) / 60 ))"
  printf 'Start it with:  open "%s"\n' "$BUILT_APP"
  exit 0
fi

CURRENT_STEP="install"
step "Installing into $INSTALL_DIR"
TARGET="$INSTALL_DIR/$PRODUCT.app"
[[ -n "$INSTALL_DIR" && "$TARGET" == */"$PRODUCT.app" ]] || die "Internal error: unexpected install path '$TARGET'."

# Postopek: kopija ob cilju (skrita), preverjanje, šele nato zamenjava. Stari app gre najprej na
# stran (preimenovanje v isti mapi), novi na njegovo mesto, in šele potem stari v Koš. Če karkoli
# spodleti, ostane vsaj ena delujoča kopija.
STAGING="$INSTALL_DIR/.$PRODUCT.app.partial-$$"
ditto "$BUILT_APP" "$STAGING"
xattr -dr com.apple.quarantine "$STAGING" 2>/dev/null || true
codesign --verify --deep --strict "$STAGING" || die "The copied app has an invalid signature; nothing was replaced." \
  "The new build is in: $BUILT_APP"

OLD_ASIDE=""
if [ -e "$TARGET" ]; then
  # App, ki teče, ne zamenjamo
  while app_running "$TARGET"; do
    printf '    %s is running.\n' "$PRODUCT"
    # Tu brez samodejnega "da" (TL_ASSUME_YES), sicer bi se zanka vrtela v nedogled
    TL_ASSUME_YES=0 ask_yes "    Quit it, then answer y to continue (n stops here)." || die "Not installed: $PRODUCT is still running." \
      "Quit it and run this script again. The new build is in: $BUILT_APP"
  done
  printf '    An older copy is already installed: %s\n' "$TARGET"
  if ! ask_yes "    Replace it? The old copy goes to the Trash."; then
    die "Not installed: the existing copy was kept." \
      "The new build is in: $BUILT_APP" \
      "To replace without asking:  TL_ASSUME_YES=1 scripts/build-app.sh  (or --yes)"
  fi
  OLD_ASIDE="$INSTALL_DIR/$PRODUCT (old $$).app"
  [ ! -e "$OLD_ASIDE" ] || die "Internal error: $OLD_ASIDE already exists." "Move it to the Trash and run this script again."
  mv "$TARGET" "$OLD_ASIDE" || die "Could not move the old copy aside: $TARGET" \
    "Nothing was replaced. The new build is in: $BUILT_APP"
fi

if ! mv "$STAGING" "$TARGET"; then
  # Stari app nazaj na svoje mesto
  if [ -n "$OLD_ASIDE" ] && [ ! -e "$TARGET" ]; then mv "$OLD_ASIDE" "$TARGET" || true; fi
  die "Could not move the new app into place: $TARGET" \
    "The old copy is kept (at $TARGET or $OLD_ASIDE). The new build is in: $BUILT_APP"
fi
STAGING=""

if [ -n "$OLD_ASIDE" ]; then
  if [ -x /usr/bin/trash ] && /usr/bin/trash -s "$OLD_ASIDE"; then
    ok "old copy moved to the Trash"
  elif osascript -e 'on run argv' -e 'tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)' -e 'end run' "$OLD_ASIDE" >/dev/null 2>&1; then
    ok "old copy moved to the Trash"
  else
    warn "could not move the old copy to the Trash; it is still at: $OLD_ASIDE (move it to the Trash yourself)"
  fi
fi
codesign --verify --deep --strict "$TARGET" || die "The installed copy has an invalid signature: $TARGET"
ok "installed: $TARGET"

# Druga kopija na drugem mestu bi zmedla Spotlight in Launchpad (ob izbrani mapi je to namerno)
[ "$CUSTOM_INSTALL_DIR" = "1" ] || for other in "/Applications/$PRODUCT.app" "$HOME/Applications/$PRODUCT.app"; do
  if [ -e "$other" ] && [ "$(cd "$(dirname "$other")" && pwd -P)/$PRODUCT.app" != "$TARGET" ]; then
    warn "another copy is installed at $other (an older build?). Move it to the Trash if you no longer need it."
  fi
done

ELAPSED=$((SECONDS - START_SECONDS))
cat <<EOF

${GREEN}${BOLD}Done${RESET} in $((ELAPSED / 60)) min $((ELAPSED % 60)) s. ${PRODUCT} ($APP_SIZE) is installed at:
    $TARGET

Start it: double-click it in Finder ($INSTALL_DIR), find it with Spotlight (Cmd-Space,
"$PRODUCT"), or in Terminal:  open "$TARGET"

Before the first start, in Resolume Arena: Preferences > Webserver on (port 8080) and
Preferences > OSC input on (port 7000). LTC input: the first time the app opens an audio input,
macOS asks for microphone access; click Allow. If you denied it: System Settings >
Privacy & Security > Microphone, turn on "$PRODUCT", then restart the app.

To update later: get the new source (git pull, or a new ZIP) and run this script again.
EOF
