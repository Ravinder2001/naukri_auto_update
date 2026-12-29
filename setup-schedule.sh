#!/bin/bash
# macOS version of setup-schedule.ps1: schedules only the headline save, with a LaunchAgent.
#
#   Turn on:  bash setup-schedule.sh
#   Status:   bash setup-schedule.sh --status
#   Turn off: bash setup-schedule.sh --remove
#   Dashboard always on, or not: --dashboard-on, --dashboard-off
#
# No admin rights needed. It changes no power settings.
set -euo pipefail
cd "$(dirname "$0")"
REPO="$(pwd -P)"
LABEL=com.naukri-update.refresh
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
TARGET="gui/$(id -u)/$LABEL"
die() { echo "Stopped: $*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || die "this script is for macOS"
[ "$(id -u)" -ne 0 ] || die "run this without sudo"

case "${1:-}" in
  --status)
    if launchctl print "$TARGET" >/dev/null 2>&1; then echo "LaunchAgent:     on"; else echo "LaunchAgent:     off"; fi
    exec node mac-schedule.js --status ;;
  --remove)
    launchctl bootout "$TARGET" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Schedule turned off. Settings, logs and your Naukri session are kept."
    exit 0 ;;
  --dashboard-off)
    launchctl bootout "gui/$(id -u)/com.naukri-update.dashboard" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/com.naukri-update.dashboard.plist"
    echo "The dashboard no longer starts by itself. Open it with: npm run dashboard"
    exit 0 ;;
  ""|--dashboard-on) ;;
  *) die "unknown option $1" ;;
esac

NODE="$(node -p process.execPath)" || die "Node.js was not found in this Terminal"
case "$REPO/" in "$HOME/Desktop/"*|"$HOME/Documents/"*|"$HOME/Downloads/"*) die "macOS restricts background jobs in this folder; use ~/Applications";; esac
case "$REPO$NODE" in *[\&\<\>]*) die "the folder path contains a character that is not supported";; esac

if [ "${1:-}" = --dashboard-on ]; then
  D=com.naukri-update.dashboard
  F="$HOME/Library/LaunchAgents/$D.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$F" <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$D</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>$REPO/dashboard.js</string><string>--serve</string><string>--always</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>$REPO/launchd-errors.log</string>
</dict></plist>
P
  plutil -lint "$F" >/dev/null || die "the dashboard file is not valid"
  launchctl bootout "gui/$(id -u)/$D" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "gui/$(id -u)/$D" >/dev/null 2>&1 || break; sleep 1; done
  launchctl enable "gui/$(id -u)/$D"
  launchctl bootstrap "gui/$(id -u)" "$F" || die "macOS did not load the dashboard"
  echo "The dashboard now starts with your Mac. Bookmark: http://127.0.0.1:4747"
  exec "$NODE" dashboard.js
fi

node mac-schedule.js --ready || die "run this first and get SUCCESS: npm run update"

echo
echo "Checking that your Naukri login lasts (a Brave window opens briefly, nothing is changed)..."
node naukri-profile-refresh.js check || die "Naukri did not stay logged in after the window closed, so scheduled runs would fail. Nothing was turned on"

echo
echo "This turns on the four daily runs by adding one file:"
echo "  $PLIST"
echo "Each run adds or removes the full stop at the end of your headline."
read -r -p "Turn it on? (y/n) " ok
[ "$ok" = y ] || [ "$ok" = yes ] || { echo "Nothing changed."; exit 0; }

mkdir -p "$HOME/Library/LaunchAgents"
{
cat <<P
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>$REPO/mac-schedule.js</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>300</integer>
  <key>StandardErrorPath</key><string>$REPO/launchd-errors.log</string>
  <key>StartCalendarInterval</key><array>
P
for m in 0 5 10 15 20 25 30 35 40 45 50 55; do echo "    <dict><key>Minute</key><integer>$m</integer></dict>"; done
echo "  </array>"
echo "</dict></plist>"
} > "$PLIST"
plutil -lint "$PLIST"
launchctl bootout "$TARGET" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do launchctl print "$TARGET" >/dev/null 2>&1 || break; sleep 1; done
launchctl enable "$TARGET"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl print "$TARGET" >/dev/null || die "macOS did not load the LaunchAgent"
echo
echo "Schedule is on."
exec node mac-schedule.js --status
