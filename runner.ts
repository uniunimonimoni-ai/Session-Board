#!/usr/bin/env bun
// コマンドの実行係。スクリプトを動かしたい PC で常駐させる。
// ~/.claude-board/commands.json に書いたコマンドだけを実行する (掲示板から届くのはコマンド名だけ)。
// 掲示板で「/名前」と送ると、2秒以内にここが受け取って実行し、結果を掲示板に返す。
//
// ログイン画面などを出すスクリプトはデスクトップに表示する必要があるので、
// サービスではなく「ログオン時に、そのユーザーで」起動すること (README 参照)。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { USER_DIR, api, loadConfig, type Config } from './lib'

type Command = { description?: string; run: string[]; cwd?: string; timeoutSec?: number }
type CommandFile = { name?: string; commands: Record<string, Command> }

// claude-board.js にまとめたものを「claude-board.js runner」で起動する。
// commands.json は ~/.claude-board に置く (config.json と同じ場所。作業フォルダには置かない)
let cfg: Config
const FILE = process.env.CLAUDE_BOARD_COMMANDS ?? join(USER_DIR, 'commands.json')
const POLL_MS = 2000
const MAX_TIMEOUT = 540 // 掲示板は 10 分で失敗扱いにするので、それより短くする
// 実行係は画面なしで動くことが多いので、ログをファイルにも書く (失敗の理由を後から見られるように)
const LOG_FILE = process.env.CLAUDE_BOARD_RUNNER_LOG ?? join(USER_DIR, 'runner.log')
const LOG_MAX = 1024 * 1024 // 1MB を超えたら .old に回す
function log(...a: unknown[]) {
  const line = [new Date().toLocaleString('ja-JP'), ...a.map(x => typeof x === 'string' ? x : String(x))].join(' ')
  console.log(line)
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true })
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX) renameSync(LOG_FILE, LOG_FILE + '.old')
    appendFileSync(LOG_FILE, line + '\n')
  } catch {}
}
const tail = (s: string, n = 15) => s.split(/\r?\n/).slice(-n).join('\n')

let file: CommandFile = { commands: {} }
let mtime = 0
function reload() {
  if (!existsSync(FILE)) { if (mtime !== -1) log(`${FILE} がありません。コマンドなしで待機します`); mtime = -1; file = { commands: {} }; return }
  const t = statSync(FILE).mtimeMs
  if (t === mtime) return
  try {
    const f = JSON.parse(readFileSync(FILE, 'utf8').replace(/^﻿/, '')) as CommandFile // メモ帳などが付ける BOM を外す
    for (const [k, c] of Object.entries(f.commands ?? {})) {
      if (!/^[A-Za-z0-9_-]+$/.test(k) || !Array.isArray(c.run) || !c.run.length) throw new Error(`コマンド「${k}」の書き方が違います (名前は英数字と - _、run は配列)`)
    }
    file = { name: f.name, commands: f.commands ?? {} }
    mtime = t
    log(`commands.json を読みました: ${Object.keys(file.commands).map(k => '/' + k).join(' ') || '(なし)'}`)
  } catch (e) {
    mtime = t
    log(`commands.json を読めませんでした: ${(e as Error).message}`)
  }
}

// ログに出す名前 (掲示板に出る名前は、サーバーが token のマシン名に固定する)
const NAME = () => file.name || cfg?.name || hostname()

async function runJob(id: string, name: string) {
  const c = file.commands[name]
  if (!c) {
    await report(id, false, `この PC の commands.json に「${name}」がありません`, null)
    return
  }
  const timeout = Math.min(c.timeoutSec ?? 300, MAX_TIMEOUT) * 1000
  log(`実行: /${name} → ${c.run.join(' ')}`)
  try {
    const p = Bun.spawn(c.run, { cwd: c.cwd, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', windowsHide: false })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; p.kill() }, timeout)
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    clearTimeout(timer)
    const output = [out.trim(), err.trim()].filter(Boolean).join('\n') + (timedOut ? `\n(${timeout / 1000} 秒で打ち切りました)` : '')
    const ok = code === 0 && !timedOut
    log(`終了: /${name} (終了コード ${code})` + (ok ? '' : `\n--- 出力の最後 ---\n${tail(output) || '(出力なし)'}`))
    await report(id, ok, output, code)
  } catch (e) {
    log(`起動できませんでした: /${name}: ${(e as Error).message}`)
    await report(id, false, `起動できませんでした: ${(e as Error).message}`, null)
  }
}

async function report(id: string, ok: boolean, output: string, exitCode: number | null) {
  for (let i = 0; i < 5; i++) {
    try { await api(cfg, `/api/jobs/${id}`, { method: 'POST', body: JSON.stringify({ ok, output, exitCode }) }); return }
    catch { await Bun.sleep(3000) }
  }
  log(`結果を掲示板に送れませんでした (job ${id})`)
}

let busy = false
let lastErr = ''
async function tick() {
  if (busy) return
  busy = true
  try {
    reload()
    const commands = Object.entries(file.commands).map(([name, c]) => ({ name, description: c.description ?? '' }))
    const r = await api(cfg, '/api/runners/poll', { method: 'POST', body: JSON.stringify({ name: NAME(), host: hostname(), commands }) })
    if (lastErr) { log('掲示板につながりました'); lastErr = '' }
    for (const j of r.jobs ?? []) await runJob(j.id, j.command) // 1 つずつ順番に実行する
  } catch (e) {
    // 掲示板が止まっている間は静かに待つ (同じエラーは続けて書かない)
    const msg = (e as Error).message
    if (msg !== lastErr) { log(`掲示板につながりません: ${msg}`); lastErr = msg }
    return
  } finally {
    busy = false
  }
}

export async function runRunner() {
  cfg = loadConfig()
  reload()
  log(`実行係を起動しました: ${NAME()} → ${cfg.url}（コマンド: ${FILE}、ログ: ${LOG_FILE}）`)
  setInterval(tick, POLL_MS)
  tick()
  await new Promise(() => {}) // 常駐する
}

// 「bun runner.ts」と直接起動したとき
if (import.meta.main) await runRunner()
