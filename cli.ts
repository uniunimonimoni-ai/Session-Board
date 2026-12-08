#!/usr/bin/env bun
// 配る側 (各マシン) の入口。1 つの JS にまとめ、署名のある bun.exe と一緒に配る:
//   bun build cli.ts --target bun --outfile dist/claude-board.js   (build.ps1)
// (bun build --compile で作った exe は署名が無く、スマート アプリ コントロールが有効な PC では止められるため)
// 以下の claude-board は「~/.claude-board/bun.exe ~/.claude-board/claude-board.js」のこと
//
//   claude-board channel              … Claude Code が MCP サーバーとして起動する (setup で登録)
//   claude-board hook                 … Stop / StopFailure / Notification の hooks から呼ばれる (setup で登録)
//   claude-board hooks                … ~/.claude/settings.json の hooks だけを入れ直す (新しいイベントを足したとき)
//   claude-board run [@ラベル] [claude の引数…]
//                                     … Channel を有効にして claude を起動する (cb.cmd から呼ぶ)
//   claude-board runner               … コマンドの実行係。~/.claude-board/commands.json のものだけを実行する
//   claude-board setup --name <呼び名> [--url <URL>]
//                                     … このマシンに入れる (設定・MCP 登録・hooks・cb.cmd)
//   claude-board check                … 掲示板につながるか確かめる
//   どのコマンドにも --config <path> を付けると、その設定ファイルを使う (環境変数 CLAUDE_BOARD_CONFIG と同じ)
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { USER_DIR, api, configPath, loadConfig, sessionDir, sessionIdentity, threadKey, type Config } from './lib'
import { runChannel } from './channel'
import { runHook } from './hook'
import { runRunner } from './runner'

const BUN = join(USER_DIR, 'bun.exe')
const JS = join(USER_DIR, 'claude-board.js')
const fwd = (p: string) => p.replace(/\\/g, '/')
const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

async function run(args: string[]) {
  const env = { ...process.env }
  if (args[0]?.startsWith('@')) env.CLAUDE_BOARD_LABEL = args.shift()!.slice(1)
  env.CLAUDE_BOARD_RUN = '1' // このセッションは掲示板の書き込みを受け取れる (チャネルが有効)
  const FLAG = '--dangerously-load-development-channels'
  if (!args.includes(FLAG)) args.push(FLAG, 'server:board')
  const child = Bun.spawn(['claude', ...args], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env })
  process.on('SIGINT', () => {}) // Ctrl+C は claude 側で扱う
  process.exit(await child.exited)
}

async function check() {
  const cfg = loadConfig()
  const { name, label } = sessionIdentity(cfg)
  console.log(`設定: ${configPath()}`)
  console.log(`掲示板: ${cfg.url}`)
  console.log(`呼び名: ${name || '(なし)'}  このフォルダのスレッド: ${threadKey(sessionDir(process.cwd()), name, label).title}`)
  await api(cfg, '/api/todos')
  console.log('接続: OK')
}

function sh(cmd: string[]) {
  const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' })
  return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() }
}

// ~/.claude/settings.json に hooks と permissions を足す。既存の設定は残し、前の版の claude-board の hook だけ置き換える
export function mergeSettings(p = join(homedir(), '.claude', 'settings.json')) {
  const raw = existsSync(p) ? readFileSync(p, 'utf8') : '{}'
  const s = JSON.parse(raw.replace(/^﻿/, '') || '{}')
  if (existsSync(p)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    writeFileSync(`${p}.bak-claude-board-${stamp}`, raw)
  }
  // command と args に分けてシェルを通さない。1 本の文字列（"bun.exe" "claude-board.js" hook）だと、
  // フックを PowerShell が解釈するマシン（環境による）で「引用符の文字列が 2 つ並んでいる」構文エラーになる
  const hook = { type: 'command', command: fwd(BUN), args: [fwd(JS), 'hook'], timeout: 10 }
  const isOurs = (h: any) => String(h.command ?? '').includes('claude-board') || (h.args ?? []).some((a: any) => String(a).includes('claude-board'))
  s.hooks ??= {}
  for (const ev of ['Stop', 'StopFailure', 'Notification']) {
    const groups = (s.hooks[ev] ?? []) as any[]
    const kept = groups
      .map(g => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) }))
      .filter(g => g.hooks.length)
    kept.push({ hooks: [{ ...hook }] })
    s.hooks[ev] = kept
  }
  s.permissions ??= {}
  s.permissions.allow ??= []
  const up = fwd(join(USER_DIR, 'uploads'))
  const readRule = `Read(//${up[0].toLowerCase()}${up.slice(2)}/**)`
  for (const rule of ['mcp__board', readRule]) if (!s.permissions.allow.includes(rule)) s.permissions.allow.push(rule)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, JSON.stringify(s, null, 2) + '\n')
  return p
}

// どのフォルダからでも「cb」で起動できるようにする。PATH に入っている ~/.local/bin (Claude Code の置き場所) に置く
function writeLauncher() {
  const body = `@echo off\r\n"${BUN}" "${JS}" run %*\r\n`
  const local = join(homedir(), '.local', 'bin')
  const inPath = (process.env.PATH ?? '').toLowerCase().split(';').some(d => d.replace(/[\\/]+$/, '') === local.toLowerCase())
  const dir = inPath ? local : USER_DIR
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cb.cmd'), body)
  return { path: join(dir, 'cb.cmd'), inPath }
}

async function setup() {
  const name = arg('--name')
  if (!name) throw new Error('--name <呼び名> を付けてください (例: PC1、LAB、NOTE)')
  mkdirSync(USER_DIR, { recursive: true })

  // 1. bun.exe と claude-board.js を ~/.claude-board に置く (ネットワークの共有フォルダから実行しても、共有が外れたら動かなくなるため)
  for (const [from, to] of [[process.execPath, BUN], [Bun.main, JS]]) {
    if (from.toLowerCase() === to.toLowerCase()) continue
    if (basename(from).toLowerCase() !== basename(to).toLowerCase())
      throw new Error(`配布フォルダの bun.exe と claude-board.js で実行してください (今: ${from})`)
    copyFileSync(from, to)
    console.log(`置いた: ${to}`)
  }

  // 2. 設定。token はここでは表示しない
  const cp = join(USER_DIR, 'config.json')
  const old: Partial<Config> = existsSync(cp) ? JSON.parse(readFileSync(cp, 'utf8')) : {}
  const token = process.env.CLAUDE_BOARD_TOKEN || old.token
  if (!token) throw new Error('token がありません。setup.ps1 から実行してください (token を伏せ字で聞きます)')
  const cfg: Config = { url: (arg('--url') ?? old.url ?? 'http://127.0.0.1:8787').replace(/\/+$/, ''), token, name }
  writeFileSync(cp, JSON.stringify(cfg, null, 2) + '\n')
  console.log(`設定: ${cp}（url=${cfg.url}、name=${name}）`)

  // 3. つながるか
  try {
    await api(cfg, '/api/todos')
    console.log('接続: OK')
  } catch (e) {
    console.log(`接続: 失敗 (${(e as Error).message})。url と token、ファイアウォールを確かめてください。設定は残します`)
  }

  // 4. MCP サーバーとして登録 (ユーザー単位)
  sh(['claude', 'mcp', 'remove', '--scope', 'user', 'board'])
  const add = sh(['claude', 'mcp', 'add', '--scope', 'user', 'board', '--', BUN, JS, 'channel'])
  console.log(add.ok ? 'MCP: board を登録' : `MCP: 登録できませんでした\n${add.out}`)

  // 5. hooks と permissions
  console.log(`hooks: ${mergeSettings()} に Stop / Notification を登録（元の設定は .bak-claude-board-* に保存）`)

  // 6. 起動用の cb.cmd
  const l = writeLauncher()
  console.log(`起動: ${l.path}${l.inPath ? '' : '（PATH に無い場所です。フルパスで実行するか、PATH に足してください）'}`)
  console.log('\n使い方: 作業フォルダで  cb            … 掲示板につないで claude を起動')
  console.log('                       cb --continue … 続きから')
  console.log('                       cb @仕様書    … 同じフォルダで別のセッションを分けるとき（スレッドが別になる）')
}

if (import.meta.main) {
  // --config <path>: 設定ファイルを指定する (実行係だけ別の設定にする、など)。claude には渡さないので取り除く
  const ci = process.argv.indexOf('--config')
  if (ci > 1 && process.argv[ci + 1]) {
    process.env.CLAUDE_BOARD_CONFIG = process.argv[ci + 1]
    process.argv.splice(ci, 2)
  }
  const [cmd, ...rest] = process.argv.slice(2)
  try {
    switch (cmd) {
      case 'channel': await runChannel(); break
      case 'hook': await runHook(await Bun.stdin.text()); process.exit(0)
      case 'run': await run(rest); break
      case 'runner': await runRunner(); break
      case 'setup': await setup(); break
      case 'hooks': console.log(`hooks を入れ直しました: ${mergeSettings()}`); break
      case 'check': await check(); break
      default:
        console.log('claude-board channel | hook | run [@ラベル] [引数…] | runner | setup --name <呼び名> [--url <URL>] | check')
    }
  } catch (e) {
    console.error(`[claude-board] ${(e as Error).message}`)
    process.exit(1)
  }
}
