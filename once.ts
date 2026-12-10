#!/usr/bin/env bun
// 1回だけ使えるリンクを作る (token を手で打ったり、ファイルに入れて配ったりしないため)。
//   bun once.ts [分数]                    … 画面のログイン用 (スマホ・ブラウザに画面用の token を入れる)
//   bun once.ts --machine HOST [分数]     … そのマシンの config.json を受け取る用 (インストーラーの 1 行も出す)
//   bun once.ts --new-machine 5540 [--group office] [分数]
//                                         … マシンを config.json に足して (token を作る)、インストーラーの 1 行を出す。
//                                           サーバーは config.json の変更を自動で読み直すので、再起動は要らない
//        マシンで:  curl.exe -o %USERPROFILE%\.claude-board\config.json "<リンク>"
// 既定は 15 分。使うとリンクは消える。複数作ってもよい
import { copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { configPath, loadConfig } from './lib'

const stamp = () => { const d = new Date(), z = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}` }
const args = process.argv.slice(2)
const take = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : undefined }
const newMachine = take('--new-machine')
const group = take('--group')
let machine = take('--machine')
if (newMachine) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(newMachine)) { console.error('マシン名は英数字・-・_ で 32 文字まで'); process.exit(1) }
  if (group && !['home', 'office'].includes(group)) { console.error('--group は home か office'); process.exit(1) }
  // loadConfig は token を書き換えるので、ファイルをそのまま読んで足す
  const p = configPath()
  const raw = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
  raw.machines ??= {}
  if (raw.machines[newMachine]) { console.error(`「${newMachine}」はもうあります。リンクだけなら --machine ${newMachine}`); process.exit(1) }
  copyFileSync(p, `${p}.bak-${stamp()}-pre-${newMachine}`)
  raw.machines[newMachine] = { token: randomBytes(32).toString('base64url'), hosts: [], ...(group && group !== 'home' ? { group } : {}) }
  writeFileSync(p, JSON.stringify(raw, null, 2))
  console.log(`足した: ${newMachine}（グループ ${group ?? 'home'}）。サーバーは数秒で読み直します`)
  machine = newMachine
}
const cfg = loadConfig()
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
if (machine) {
  console.log(`${machine} のマシンの PowerShell で (${minutes} 分以内に 1 回だけ):`)
  console.log(`  irm "${base}/install.ps1?once=${code}" | iex`)
  console.log(`(config.json だけ欲しいとき: curl.exe -o %USERPROFILE%\\.claude-board\\config.json "${base}/config?once=${code}")`)
} else console.log(`${base}/?once=${code}  (画面のログイン。${minutes} 分以内に 1 回だけ)`)
