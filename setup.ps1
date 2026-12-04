# claude-board をこのマシンに入れる（各マシンで 1 回）
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Name PC1 -Url http://<掲示板の PC の IP>:8787
# token は伏せ字で聞き、%USERPROFILE%\.claude-board\config.json にだけ書く（作業場には置かない）
param(
  [Parameter(Mandatory = $true)][string]$Name,
  [Parameter(Mandatory = $true)][string]$Url
)
$ErrorActionPreference = 'Stop'
$bun = Join-Path $PSScriptRoot 'bun.exe'
$js = Join-Path $PSScriptRoot 'claude-board.js'
foreach ($f in $bun, $js) { if (-not (Test-Path $f)) { throw "見つかりません: $f" } }
$cfg = Join-Path $env:USERPROFILE '.claude-board\config.json'
if (-not (Test-Path $cfg)) {
  $s = Read-Host '掲示板の token（掲示板の PC の config.json の token）' -AsSecureString
  $env:CLAUDE_BOARD_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
}
try {
  & $bun $js setup --name $Name --url $Url
  if ($LASTEXITCODE -ne 0) { throw "setup が失敗しました ($LASTEXITCODE)" }
} finally {
  Remove-Item Env:CLAUDE_BOARD_TOKEN -ErrorAction SilentlyContinue
}

# DISABLE_TELEMETRY があると Claude Code がチャネル機能を無効にし、掲示板 → セッションの受信が黙って止まる。
# 値が 0 でも同じなので、キーごと消す（DISABLE_ERROR_REPORTING などは残してよい）。
$userSettings = Join-Path $env:USERPROFILE '.claude\settings.json'
if (Test-Path $userSettings) {
  $raw = [IO.File]::ReadAllText($userSettings)
  $fixed = [regex]::Replace($raw, '(?m)^[ \t]*"DISABLE_TELEMETRY"[ \t]*:[ \t]*("[^"]*"|[0-9]+|true|false)[ \t]*,?[ \t]*\r?\n', '')
  if ($fixed -ne $raw) {
    $fixed = [regex]::Replace($fixed, ',(\s*\})', '$1')   # 最後の要素だった場合に残る末尾のカンマを消す
    try { $null = $fixed | ConvertFrom-Json } catch { throw "settings.json の DISABLE_TELEMETRY を消せませんでした。手で消してください: $userSettings" }
    Copy-Item $userSettings "$userSettings.bak-claude-board-$(Get-Date -Format yyyyMMddHHmmss)"
    [IO.File]::WriteAllText($userSettings, $fixed, (New-Object Text.UTF8Encoding $false))
    Write-Host 'settings.json から DISABLE_TELEMETRY を削除しました（掲示板からの受信を有効にするため）。'
  }
}
foreach ($scope in 'User', 'Machine') {
  if ($null -ne [Environment]::GetEnvironmentVariable('DISABLE_TELEMETRY', $scope)) {
    Write-Warning "環境変数 DISABLE_TELEMETRY が $scope に設定されています。掲示板からの受信が止まるので、削除してください。"
  }
}

Write-Host ''
Write-Host '次に、作業フォルダで「cb」と打って起動してください（初回の警告画面では I am using this for local development を選ぶ）。'
