#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

npx cap sync android
cd android

export JAVA_HOME="${JAVA_HOME:-/home/robin/.local/share/PrismLauncher/java/java-runtime-delta}"
export ANDROID_HOME="${ANDROID_HOME:-/home/robin/Android/Sdk}"

./gradlew assembleDebug "-Dorg.gradle.java.home=${JAVA_HOME}"
