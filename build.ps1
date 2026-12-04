# 配布物を dist\ に作る: claude-board.js（依存をまとめた 1 ファイル）、bun.exe（署名付きの本体をコピー）、setup.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) { $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe' }
& $bun install --frozen-lockfile
& $bun build cli.ts --target bun --outfile dist\claude-board.js
Copy-Item $bun dist\bun.exe -Force
Copy-Item setup.ps1 dist\setup.ps1 -Force
Remove-Item dist\claude-board.exe -ErrorAction SilentlyContinue
Get-ChildItem dist | Format-Table Name, Length
