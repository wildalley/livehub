#!/usr/bin/env bash
# 编译可与正式版共存的 ARM64 测试包，使用本机 Android 调试证书。
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -f .run/android/env ]]; then
  source .run/android/env
fi
: "${ANDROID_HOME:?请设置 ANDROID_HOME}" "${NDK_HOME:?请设置 NDK_HOME}"
export ORG_GRADLE_PROJECT_livehubPreview=true
export CARGO_PROFILE_RELEASE_OPT_LEVEL=s
export CARGO_PROFILE_RELEASE_LTO=fat
version=${LIVEHUB_PREVIEW_VERSION:-0.5.15}
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "版本号应为 x.y.z" >&2
  exit 1
fi
(
  cd src-tauri
  npx --yes @tauri-apps/cli@^2 android build --ci --apk --target aarch64 --config "{\"version\":\"$version\"}"
)
apk=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
mkdir -p dist
cp "$apk" "dist/livehub-v$version-preview-arm64.apk"
