#!/bin/bash
# Installs the food tracker server on this Mac and starts it at every login.
# Safe to run again, to update it or to change the password. Your entries are kept.
set -euo pipefail
cd "$(dirname "$0")"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node is not installed. Get it from https://nodejs.org and run this again."; exit 1; }
HOME_DIR="$HOME/Library/Application Support/FoodTracker"
AGENT="$HOME/Library/LaunchAgents/local.foodtracker.plist"
mkdir -p "$HOME_DIR/data" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
chmod 700 "$HOME_DIR" "$HOME_DIR/data"

HINT=""
[ -f "$HOME_DIR/data/food.db" ] && HINT=" (or press Return to keep the current one)"
while true; do
  read -r -s -p "Choose a password, at least 10 characters$HINT: " PASSWORD; echo
  [ -z "$PASSWORD" ] && [ -n "$HINT" ] && break
  [ "${#PASSWORD}" -ge 10 ] || { echo "Too short."; continue; }
  read -r -s -p "Type it again: " AGAIN; echo
  [ "$PASSWORD" = "$AGAIN" ] && break
  echo "Those did not match."
done
read -r -p "Your GitHub username (Return to skip): " GITHUB_USER

rm -rf "$HOME_DIR/server" "$HOME_DIR/docs"
cp -R server docs "$HOME_DIR/"
SERVER="$HOME_DIR/server/server.mjs"
[ -z "$PASSWORD" ] || printf '%s' "$PASSWORD" | "$NODE" "$SERVER" set-password
[ -z "$GITHUB_USER" ] || "$NODE" "$SERVER" set-origin "https://$GITHUB_USER.github.io"

cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>local.foodtracker</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$SERVER</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/FoodTracker.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/FoodTracker.log</string>
</dict></plist>
PLIST
launchctl bootout "gui/$(id -u)/local.foodtracker" 2>/dev/null || true
for _ in 1 2 3 4 5; do
  launchctl bootstrap "gui/$(id -u)" "$AGENT" 2>/dev/null && STARTED=1 && break
  sleep 1
done
[ "${STARTED:-}" ] || { echo "macOS would not start the server. Log: ~/Library/Logs/FoodTracker.log"; exit 1; }
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -fs -o /dev/null http://localhost:4870/ && { echo "Done. Open http://localhost:4870 on this Mac and sign in."; exit 0; }
  sleep 1
done
echo "The server did not answer. Log: ~/Library/Logs/FoodTracker.log"; exit 1
