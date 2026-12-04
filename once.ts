#!/usr/bin/env bun
// 1回だけ使えるリンクを作る (token を手で打ったり、ファイルに入れて配ったりしないため)。
//   bun once.ts [分数]                    … 画面のログイン用 (スマホ・ブラウザに画面用の token を入れる)
//   bun once.ts --machine HOST [分数]     … そのマシンの config.json を受け取る用
//        マシンで:  curl.exe -o %USERPROFILE%\.claude-board\config.json "<リンク>"
// 既定は 15 分。使うとリンクは消える。複数作ってもよい
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { loadConfig } from './lib'

const cfg = loadConfig()
const args = process.argv.slice(2)
const mi = args.indexOf('--machine')
const machine = mi >= 0 ? args.splice(mi, 2)[1] : undefined
const minutes = Number(args[0] ?? 15)
if (machine && !cfg.machines?.[machine]) { console.error(`config.json の machines に「${machine}」がありません`); process.exit(1) }
if (!machine && !cfg.userToken) { console.error('config.json に userToken がありません'); process.exit(1) }

const file = join(import.meta.dir, 'data', 'login-once.json')
mkdirSync(join(import.meta.dir, 'data'), { recursive: true })
let list: any[] = []
try { if (existsSync(file)) { const raw = JSON.parse(readFileSync(file, 'utf8')); list = Array.isArray(raw) ? raw : [raw] } } catch {}
list = list.filter(o => Date.now() < o.expires)
const code = randomBytes(18).toString('base64url')
list.push({ code, expires: Date.now() + minutes * 60_000, ...(machine ? { machine } : {}) })
writeFileSync(file, JSON.stringify(list))

const base = process.env.CLAUDE_BOARD_PUBLIC_URL ?? (cfg as any).publicUrl ?? cfg.url
console.log(machine
  ? `${base}/config?once=${code}  (${machine} の config.json。${minutes} 分以内に 1 回だけ)`
  : `${base}/?once=${code}  (画面のログイン。${minutes} 分以内に 1 回だけ)`)
