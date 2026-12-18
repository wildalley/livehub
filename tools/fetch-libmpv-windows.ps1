# 下载 shinchiro/mpv-winbuild-cmake 的 libmpv 开发包，生成 mpv.lib（需在 MSVC 开发者环境中运行）。
# 输出到 GITHUB_ENV：MPV_LIB_DIR（mpv.lib 与 DLL 所在目录）、MPV_DLL_NAME（DLL 文件名）。
$ErrorActionPreference = "Stop"
$headers = @{ "User-Agent" = "LiveHub-CI" }
$releases = Invoke-RestMethod -Uri "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases?per_page=10" -Headers $headers
$asset = $null
foreach ($rel in $releases) {
  $asset = $rel.assets | Where-Object { $_.name -match '^mpv-dev-x86_64-\d+.*\.7z$' } | Select-Object -First 1
  if ($asset) { break }
}
if (-not $asset) { throw "Could not find mpv-dev-x86_64 .7z asset" }
Write-Host "Downloading $($asset.name) from $($asset.browser_download_url)"
New-Item -ItemType Directory -Force -Path mpv-dev | Out-Null
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile mpv-dev/mpv-dev.7z
7z x mpv-dev/mpv-dev.7z -ompv-dev -y | Out-Null
$allFiles = Get-ChildItem -Path mpv-dev -Recurse -File
Write-Host "Extracted files:"
$allFiles | ForEach-Object { Write-Host "  $($_.FullName)" }
$dllFile = $allFiles | Where-Object { $_.Name -match 'mpv.*\.dll$' } | Select-Object -First 1
if (-not $dllFile) { throw "Missing libmpv DLL in mpv-dev archive" }
$libDir = (Resolve-Path mpv-dev).Path
$defFile = $allFiles | Where-Object { $_.Extension -eq '.def' } | Select-Object -First 1
if ($defFile) {
  $defPath = $defFile.FullName
} else {
  $defPath = Join-Path $libDir "mpv.def"
  $exports = & dumpbin.exe /nologo /exports $dllFile.FullName
  $names = $exports | ForEach-Object {
    if ($_ -match '^\s*\d+\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]+\s+(\S+)') { $Matches[1] }
  }
  @("LIBRARY $($dllFile.Name)", "EXPORTS") + $names | Set-Content -Path $defPath -Encoding ascii
}
& lib.exe "/def:$defPath" "/name:$($dllFile.Name)" "/out:$libDir\mpv.lib" "/machine:x64"
if ($LASTEXITCODE -ne 0) { throw "lib.exe failed" }
if ($dllFile.FullName -ne "$libDir\$($dllFile.Name)") {
  Copy-Item $dllFile.FullName "$libDir\$($dllFile.Name)" -Force
}
"MPV_LIB_DIR=$libDir" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
"MPV_DLL_NAME=$($dllFile.Name)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
