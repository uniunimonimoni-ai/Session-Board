#!/usr/bin/env bun
// VS Code 拡張の claudeCode.claudeProcessWrapper 用ラッパー。
// 拡張は「ラッパー <同梱の claude.exe のパス> <引数...>」の形で起動するので、
// 引数の最後に掲示板の Channel を有効にするフラグを足して、そのまま claude.exe を起動する。
// exe にする: bun build --compile vscode-wrapper.ts --outfile claude-board-wrapper.exe
const [claude, ...args] = process.argv.slice(2)
if (!claude) {
  console.error('[claude-board wrapper] claude の実行ファイルのパスが渡されていません')
  process.exit(1)
}
const FLAG = '--dangerously-load-development-channels'
if (!args.includes(FLAG)) args.push(FLAG, 'server:board')

const child = Bun.spawn([claude, ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: process.env })
const stop = () => { try { child.kill() } catch {} }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('exit', stop)
process.exit(await child.exited)
