# claude-board のインストーラー（掲示板サーバーが下の $base と $once を埋めて配る）
#   新しいマシン: irm "http://<掲示板>:8787/install.ps1?once=<コード>" | iex   （コードは C5 で bun once.ts --new-machine <名前>）
#   更新だけ:     irm "http://<掲示板>:8787/install.ps1" | iex                 （今の config.json の token を使う）
# やること: config.json を受け取る → bun.exe と claude-board.js を掲示板から取る → setup（MCP・hooks・cb.cmd）
#           → cb を PATH に通す → 作業フォルダを作る
& {
  $ErrorActionPreference = 'Stop'
  $base = '__BASE__'
  $once = '__ONCE__'
  $cb = Join-Path $env:USERPROFILE '.claude-board'
  $cfgPath = Join-Path $cb 'config.json'
  New-Item -ItemType Directory -Force $cb | Out-Null
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { Write-Host 'curl.exe がありません（Windows 10 1803 以降が必要です）' -ForegroundColor Red; return }

  # 1. config.json（url・token・name）
  if ($once) {
    $tmp = "$cfgPath.new"
    & curl.exe -fsS -o $tmp "$base/config?once=$once"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $tmp)) {
      Remove-Item $tmp -ErrorAction SilentlyContinue
      Write-Host 'リンクが使えません（使用済みか期限切れ）。C5 で作り直してもらってください。' -ForegroundColor Red; return
    }
    if (Test-Path $cfgPath) { Copy-Item $cfgPath "$cfgPath.bak-$(Get-Date -Format yyyyMMddHHmmss)" }
    Move-Item $tmp $cfgPath -Force
    Write-Host '設定: config.json を受け取りました'
  } elseif (-not (Test-Path $cfgPath)) {
    Write-Host 'config.json がありません。C5 で bun once.ts --new-machine <名前> を実行して、出てきた 1 行を使ってください。' -ForegroundColor Red; return
  }
  $c = [IO.File]::ReadAllText($cfgPath) | ConvertFrom-Json
  if (-not $c.token -or -not $c.name) { Write-Host "config.json に token か name がありません: $cfgPath" -ForegroundColor Red; return }
  $hdr = "x-board-token: $($c.token)"

  # 2. bun.exe（無いときだけ。約 110MB）と claude-board.js（毎回最新）
  $bun = Join-Path $cb 'bun.exe'
  $js = Join-Path $cb 'claude-board.js'
  if (-not (Test-Path $bun)) {
    Write-Host 'bun.exe を取得中（約 110MB）...'
    & curl.exe -fS -# -H $hdr -o "$bun.tmp" "$base/dist/bun.exe"
    if ($LASTEXITCODE -ne 0) { Remove-Item "$bun.tmp" -ErrorAction SilentlyContinue; Write-Host 'bun.exe を取れませんでした' -ForegroundColor Red; return }
    Move-Item "$bun.tmp" $bun -Force
  }
  & curl.exe -fsS -H $hdr -o "$js.tmp" "$base/dist/claude-board.js"
  if ($LASTEXITCODE -ne 0) { Remove-Item "$js.tmp" -ErrorAction SilentlyContinue; Write-Host 'claude-board.js を取れませんでした（token が違う？）' -ForegroundColor Red; return }
  Move-Item "$js.tmp" $js -Force
  Write-Host "取得: $bun と $js"

  # 3. setup（MCP 登録・hooks・cb.cmd）。claude が無いと MCP 登録ができない
  if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Host 'claude（Claude Code）が見つかりません。先に Claude Code を入れてから、もう一度この 1 行を実行してください（更新だけなら once なしの 1 行で可）。' -ForegroundColor Yellow
  }
  & $bun $js setup --name $c.name --url $c.url
  if ($LASTEXITCODE -ne 0) { Write-Host "setup が失敗しました ($LASTEXITCODE)" -ForegroundColor Red; return }

  # 4. DISABLE_TELEMETRY があると掲示板からの受信が黙って止まるので、settings.json から消す
  $userSettings = Join-Path $env:USERPROFILE '.claude\settings.json'
  if (Test-Path $userSettings) {
    $raw = [IO.File]::ReadAllText($userSettings)
    $fixed = [regex]::Replace($raw, '(?m)^[ \t]*"DISABLE_TELEMETRY"[ \t]*:[ \t]*("[^"]*"|[0-9]+|true|false)[ \t]*,?[ \t]*\r?\n', '')
    if ($fixed -ne $raw) {
      $fixed = [regex]::Replace($fixed, ',(\s*\})', '$1')
      try { $null = $fixed | ConvertFrom-Json } catch { Write-Host "settings.json の DISABLE_TELEMETRY を手で消してください: $userSettings" -ForegroundColor Yellow; $fixed = $null }
      if ($fixed) {
        Copy-Item $userSettings "$userSettings.bak-claude-board-$(Get-Date -Format yyyyMMddHHmmss)"
        [IO.File]::WriteAllText($userSettings, $fixed, (New-Object Text.UTF8Encoding $false))
        Write-Host 'settings.json から DISABLE_TELEMETRY を削除しました'
      }
    }
  }
  foreach ($scope in 'User', 'Machine') {
    if ($null -ne [Environment]::GetEnvironmentVariable('DISABLE_TELEMETRY', $scope)) {
      Write-Host "環境変数 DISABLE_TELEMETRY（$scope）を消してください。掲示板からの受信が止まります。" -ForegroundColor Yellow
    }
  }

  # 5. cb を PATH に通す（setup は PATH に .local\bin が無いと cb.cmd を .claude-board に置く）
  if (Test-Path (Join-Path $cb 'cb.cmd')) {
    $up = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($up -split ';' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') })
    if ($parts -notcontains $cb) {
      [Environment]::SetEnvironmentVariable('Path', (($parts + $cb) -join ';'), 'User')
      Write-Host "PATH: $cb を足しました"
    }
    if (($env:Path -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $cb) { $env:Path += ";$cb" }
  }

  # 6. 作業フォルダ（.claude の中などで起動しないように）
  $ws = Join-Path ([Environment]::GetFolderPath('MyDocuments')) "ClaudeWS\$($c.name)"
  New-Item -ItemType Directory -Force $ws | Out-Null

  Write-Host ''
  Write-Host "完了: $($c.name) として入れました。" -ForegroundColor Green
  Write-Host "起動: cd `"$ws`"; cb"
  Write-Host '（VS Code などのターミナルは、開き直すと cb が使えるようになります。初回の警告画面では I am using this for local development を選ぶ）'
}
