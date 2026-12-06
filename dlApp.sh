#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if ! command -v adb >/dev/null 2>&1; then
  echo "Error: adb not found in PATH." >&2
  exit 1
fi

if ! adb -d get-state >/dev/null 2>&1; then
  echo "No USB Android phone detected (or USB debugging not authorized)." >&2
  adb devices -l
  exit 1
fi

npm run android:apk

APK_PATH="android/app/build/outputs/apk/debug/app-debug.apk"
APP_ID="com.robindelis.repertoirestudio"

if ! adb -d install -r "$APK_PATH"; then
  echo "Replacing existing install (signature mismatch)..."
  adb -d uninstall "$APP_ID" || true
  adb -d install "$APK_PATH"
fi

adb -d shell am force-stop "$APP_ID" >/dev/null 2>&1 || true
adb -d shell am start -n "${APP_ID}/${APP_ID}.MainActivity"

echo "Repertoire Studio (${APP_ID}) updated and launched on your phone."
