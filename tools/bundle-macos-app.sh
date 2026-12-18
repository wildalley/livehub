#!/usr/bin/env bash
# 把 Homebrew 的 libmpv 及其依赖打进 Tauri 生成的 LiveHub.app，ad hoc 签名后做成 DMG。
# 用法：tools/bundle-macos-app.sh <LiveHub.app> <输出.dmg>
# 依赖：brew install mpv dylibbundler
set -euo pipefail

APP="${1:?需要 .app 路径}"
OUT="${2:?需要输出的 .dmg 路径}"
[ -d "$APP" ] || { echo "找不到 $APP" >&2; exit 1; }

BIN="$(find "$APP/Contents/MacOS" -maxdepth 1 -type f -perm -111 | head -n 1)"
[ -n "$BIN" ] || { echo "$APP 里没有可执行文件" >&2; exit 1; }
FW="$APP/Contents/Frameworks"
mkdir -p "$FW"

BREW_PREFIX="$(brew --prefix)"
# 复制 libmpv 及其传递依赖到 Frameworks，并把引用改成 @executable_path/../Frameworks/
dylibbundler -of -b -x "$BIN" -d "$FW" -p @executable_path/../Frameworks/ -s "$BREW_PREFIX/lib"

# 确认没有遗漏指向 Homebrew 的引用（用户机器上没有这些路径）
LEFT="$(otool -L "$BIN" "$FW"/*.dylib | grep -E "$BREW_PREFIX|/usr/local/" || true)"
if [ -n "$LEFT" ]; then
  echo "仍有未打包的动态库引用：" >&2
  echo "$LEFT" >&2
  exit 1
fi

codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

mkdir -p "$(dirname "$OUT")"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
hdiutil create -volname LiveHub -srcfolder "$STAGE" -ov -format UDZO "$OUT"
echo "已生成 $OUT"
