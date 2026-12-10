#!/usr/bin/env bun
// 掲示板サーバー本体。データは data/board.json (書き込み以外) と data/threads/<スレッドID>.json (スレッドごとの書き込み) に保存する
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configPath, loadConfig } from './lib'

const DATA_DIR = join(import.meta.dir, 'data')
// エラーの記録: 画面なしで動かすので、落ちた理由を data/server.log に残す (1MB を超えたら .old に回す)
const LOG = join(DATA_DIR, 'server.log')
function log(msg: string) {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    try { if (statSync(LOG).size > 1_000_000) renameSync(LOG, LOG + '.old') } catch {}
    appendFileSync(LOG, `${new Date().toLocaleString('ja-JP')} ${msg}\n`)
  } catch {}
}
const errText = (e: unknown) => e instanceof Error ? (e.stack ?? e.message) : String(e)
// 想定外のエラーでもサーバーは止めない (記録して動き続ける)
process.on('uncaughtException', e => log(`[uncaughtException] ${errText(e)}`))
process.on('unhandledRejection', e => log(`[unhandledRejection] ${errText(e)}`))

const cfg = loadConfig()
const PORT = Number(new URL(cfg.url).port || 8787)
const HOST = cfg.bind ?? '0.0.0.0'
// 画面に出す名前 (config.json の title で変えられる)
const APP_NAME: string = String((cfg as any).title ?? 'Session Board')
const esc = (v: string) => v.replace(/[&<>"'\\]/g, c => `&#${c.charCodeAt(0)};`)
const DATA = join(DATA_DIR, 'board.json')
const THREAD_DIR = join(DATA_DIR, 'threads')
const threadFile = (id: string) => join(THREAD_DIR, encodeURIComponent(id) + '.json')
const UPLOAD_DIR = join(DATA_DIR, 'uploads')
const AVATAR_DIR = join(DATA_DIR, 'avatars')
const AVATAR_LIB = join(import.meta.dir, 'avatar-lib')
const avatarLib = () => { try { return readdirSync(AVATAR_LIB).filter(f => /^[A-Za-z0-9_.-]+\.png$/.test(f)).sort() } catch { return [] } }
const MAX_UPLOAD = 50 * 1024 * 1024
const IMAGE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heic',
}
// 書き込みはスレッドごとに最新 MAX_MESSAGES 件まで残す (超えたらそのスレッドの古いものから消す)
const MAX_MESSAGES = 5000
const ONLINE_MS = 20_000

type Author = 'user' | 'claude' | 'hook' | 'system'
// dm: マシン間の伝言 (サーバーが /api/dm からだけ付ける。普通の投稿では名乗れない)
type Kind = 'chat' | 'status' | 'permission' | 'notice' | 'relay' | 'dm'
// machine: 投稿したマシン (マシンの token で書かれたとき。画面のアイコンと名前に使う)
type Msg = { seq: number; thread: string; author: Author; kind: Kind; text: string; ts: number; meta?: Record<string, string>; machine?: string }
type Thread = { id: string; title: string; path?: string; host?: string; created: number; updated: number; lastSeen?: number; archived?: boolean; archivedAt?: number; keep?: boolean; noBackup?: boolean; alert?: string; alertSeq?: number; private?: boolean; machine?: string; profile?: string; speak?: boolean; room?: { members: string[] } }
// parent: 親タスクの id (子タスクは 1 段だけ)。notes: 進捗メモ (by は 'user' かマシン名)
type TodoNote = { ts: number; text: string; by: string }
type Todo = { id: number; text: string; done: boolean; thread?: string; created: number; doneAt?: number; parent?: number; notes?: TodoNote[] }
// アンカー: 投稿 (seq) への目印。元の投稿が消えても分かるよう、スレッド名と本文の抜粋も持つ
type Anchor = { id: number; seq: number; thread: string; threadTitle: string; title: string; excerpt: string; ts: number; created: number }
// avatars: ユーザーアイコン。キーはマシン名、あなたは '__user'。値は data/avatars/ の画像のファイル名
type State = { seq: number; todoSeq: number; threads: Record<string, Thread>; messages: Msg[]; todos: Todo[]; avatars: Record<string, string>; presAvatars: Record<string, string>; anchors: Anchor[]; anchorSeq: number; quick: string[]; groups: Group[]; broadcasts: Broadcast[]; bcSeq: number; waitDone: number[]; waitAdd: number[]; ttsCfg: TtsCfg; profiles: Profile[] }
// 読み上げの設定 (画面の「おしゃべりの設定」): カッコの扱いと、読み方の置き換え (全端末共通)
// 会話プロファイル: セッションの話し方 (rules: 1 行に 1 つの指示) と、読み上げの声 (VOICEVOX の話者 id)・速さ。null はいつもの設定
type Profile = { id: string; name: string; rules: string; voice: number | null; speed: number | null }
type TtsCfg = { paren: 'drop' | 'strip' | 'keep'; abc: boolean; words: { from: string; to: string }[] }
// 一斉送信のグループ (画面で作る)。members は 'm:<マシン名>' か 't:<スレッドID>'
type Group = { id: string; name: string; members: string[] }
// 一斉送信の記録。sent は届けた先 (書き込みの seq つき)、missed は未接続で届かなかった先
type Broadcast = { id: number; ts: number; group: string; groupName: string; text: string; sent: { thread: string; title: string; seq: number }[]; missed: { thread: string; title: string }[] }
// quick: 定型文ボタン (画面の入力欄の上に並ぶ。押すとそのまま送る)

let state: State = { seq: 0, todoSeq: 0, threads: {}, messages: [], todos: [], avatars: {}, presAvatars: {}, anchors: [], anchorSeq: 0,
  quick: ['お願いします', 'OKです', 'ちょっと待って', '進めて', 'ありがとう'], groups: [], broadcasts: [], bcSeq: 0, waitDone: [], waitAdd: [],
  ttsCfg: { paren: 'drop', abc: true, words: [{ from: 'Claude', to: 'クロード' }, { from: 'VOICEVOX', to: 'ボイスボックス' }, { from: 'iPhone', to: 'アイフォン' }] }, profiles: [] }
// 書き込みが変わったスレッド (保存のとき、そのスレッドのファイルだけ書き直す) と、ファイルを消すスレッド
const dirtyThreads = new Set<string>()
const goneThreads = new Set<string>()
let boardHasMessages = false
if (existsSync(DATA)) {
  const raw = JSON.parse(readFileSync(DATA, 'utf8'))
  state = { ...state, ...raw }
  // 以前の形式 (board.json に書き込みも全部入り): 読み込んで、次の保存でスレッドごとのファイルに分ける
  boardHasMessages = Array.isArray(raw.messages)
}
if (boardHasMessages) {
  for (const m of state.messages) dirtyThreads.add(m.thread)
  log(`[save] board.json の書き込み ${state.messages.length} 件を、スレッドごとのファイルに分けます`)
} else {
  state.messages = []
  try {
    for (const f of readdirSync(THREAD_DIR)) {
      if (!f.endsWith('.json')) continue
      try { state.messages.push(...JSON.parse(readFileSync(join(THREAD_DIR, f), 'utf8'))) }
      catch (e) { log(`[load] ${f} を読めませんでした: ${errText(e)}`) }
    }
  } catch {}
  state.messages.sort((a, b) => a.seq - b.seq)
}
const threadCount = new Map<string, number>()
for (const m of state.messages) threadCount.set(m.thread, (threadCount.get(m.thread) ?? 0) + 1)
if (boardHasMessages) setTimeout(() => save(0), 1000)

// 保存: 一時ファイルに書いてから置き換える。Windows ではウイルス対策などが board.json を一瞬つかんでいて
// 置き換えが失敗する (EPERM / EBUSY) ことがあるので、失敗したら記録して少し待ってやり直す (落とさない)
let saveTimer: ReturnType<typeof setTimeout> | null = null
let saveFails = 0
function save(delay = 300) {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      mkdirSync(THREAD_DIR, { recursive: true })
      for (const id of [...dirtyThreads]) {
        const f = threadFile(id)
        writeFileSync(f + '.tmp', JSON.stringify(state.messages.filter(m => m.thread === id)))
        renameSync(f + '.tmp', f)
        dirtyThreads.delete(id)
      }
      for (const id of [...goneThreads]) {
        try { unlinkSync(threadFile(id)) } catch (e: any) { if (e?.code !== 'ENOENT') throw e }
        goneThreads.delete(id)
      }
      const { messages: _, ...rest } = state
      writeFileSync(DATA + '.tmp', JSON.stringify(rest))
      renameSync(DATA + '.tmp', DATA)
      if (saveFails) log(`[save] ${saveFails} 回失敗したあと、保存できました`)
      saveFails = 0
    } catch (e) {
      saveFails++
      if (saveFails <= 5 || saveFails % 50 === 0) log(`[save] 保存に失敗 (${saveFails} 回目): ${errText(e)}`)
      save(Math.min(1000 * saveFails, 10_000))
    }
  }, delay)
}

function upsertThread(id: string, patch: Partial<Thread> = {}) {
  const now = Date.now()
  const t = state.threads[id] ?? { id, title: id, created: now, updated: now }
  Object.assign(t, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)))
  state.threads[id] = t
  return t
}

// スレッドを消す (書き込みと添付画像も消す。TODO は残してスレッドとの紐づけだけ外す)。
// 同じフォルダのセッションがまた書き込めば、同じ ID のスレッドが新しく作られる
function deleteThread(id: string) {
  if (!state.threads[id]) return false
  for (const m of state.messages) {
    const f = m.thread === id ? (m.meta?.image ?? m.meta?.attach) : undefined
    if (f) { try { unlinkSync(join(UPLOAD_DIR, f)) } catch {} }
  }
  state.messages = state.messages.filter(m => m.thread !== id)
  threadCount.delete(id); dirtyThreads.delete(id); goneThreads.add(id)
  for (const t of state.todos) if (t.thread === id) delete t.thread
  delete state.threads[id]
  save()
  return true
}

// 自動整理: しばらく動きのないスレッドをアーカイブし、アーカイブのまま放置されたものは消す (config で日数を変更、0 で無効)
const DAY = 86_400_000
const AUTO_ARCHIVE_DAYS = cfg.autoArchiveDays ?? 3
const AUTO_DELETE_DAYS = cfg.autoDeleteDays ?? 30
function autoTidy() {
  const now = Date.now()
  for (const t of Object.values(state.threads)) {
    const last = Math.max(t.updated, t.lastSeen ?? 0)
    if (now - (t.lastSeen ?? 0) < ONLINE_MS) continue
    if (!t.archived && AUTO_ARCHIVE_DAYS > 0 && now - last > AUTO_ARCHIVE_DAYS * DAY) { t.archived = true; t.archivedAt = now; save() }
    else if (t.archived && !t.keep && AUTO_DELETE_DAYS > 0 && now - Math.max(last, t.archivedAt ?? 0) > AUTO_DELETE_DAYS * DAY) deleteThread(t.id)
  }
}
setTimeout(autoTidy, 5_000)
setInterval(autoTidy, 3_600_000)

// 自動バックアップ: 1日1回、data フォルダ (添付を除く) と config.json を zip にして backupDir に置き、backupKeepDays より古いものを消す。
// 既定は止めてある (backupDir に別のディスクのフォルダを書くと動く)・30日。失敗は server.log に残して続ける
const BACKUP_DIR = cfg.backupDir ?? ''
// 読み上げに使う VOICEVOX エンジン (このサーバーの PC で動かす。外には公開しない)
const VOICEVOX = (cfg.voicevox ?? 'http://127.0.0.1:50021').replace(/\/$/, '')
const BACKUP_KEEP_DAYS = Number(cfg.backupKeepDays ?? 30)
const ymd = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
let backupFailedDay = ''
// 添付 (data/uploads) は zip に入れず、毎時 backupDir/uploads へ新しいものだけコピーする (差分コピー)。
// 「添付をバックアップしない」にしたスレッド (noBackup) の添付はコピーしない。
// 添付の差分コピー。元から消えた添付は、消えたのに気づいてから backupKeepDays たったらバックアップからも消す
// (気づいた時刻は backupDir/uploads-index.json に覚えておく)
function syncUploads() {
  const dst = join(BACKUP_DIR, 'uploads')
  const idxFile = join(BACKUP_DIR, 'uploads-index.json')
  mkdirSync(dst, { recursive: true })
  const owner = new Map<string, string>()
  for (const m of state.messages) { const f = m.meta?.image ?? m.meta?.attach; if (f) owner.set(f, m.thread) }
  let src: string[] = []
  try { src = readdirSync(UPLOAD_DIR) } catch {}
  const srcSet = new Set(src)
  let copied = 0, bytes = 0, skipped = 0
  for (const f of src) {
    const th = owner.get(f)
    if (th && state.threads[th]?.noBackup) { skipped++; continue }
    const s = join(UPLOAD_DIR, f), d = join(dst, f)
    const st = statSync(s)
    if (!st.isFile() || f.endsWith('.tmp')) continue
    if (existsSync(d) && statSync(d).size === st.size) continue
    copyFileSync(s, d + '.tmp')
    renameSync(d + '.tmp', d)
    copied++; bytes += st.size
  }
  let miss: Record<string, number> = {}
  try { miss = JSON.parse(readFileSync(idxFile, 'utf8')).missingSince ?? {} } catch {}
  const now = Date.now()
  let removed = 0
  const have = new Set<string>()
  for (const f of readdirSync(dst)) {
    if (f.endsWith('.tmp')) { try { unlinkSync(join(dst, f)) } catch {} continue }
    if (srcSet.has(f)) continue
    have.add(f)
    miss[f] ??= now
    if (BACKUP_KEEP_DAYS > 0 && now - miss[f] > BACKUP_KEEP_DAYS * DAY) { unlinkSync(join(dst, f)); have.delete(f); removed++ }
  }
  for (const f of Object.keys(miss)) if (!have.has(f)) delete miss[f]
  writeFileSync(idxFile, JSON.stringify({ missingSince: miss }))
  if (copied || removed) log(`[backup] 添付: ${copied} 個コピー (${Math.round(bytes / 1024)} KB)、${removed} 個削除、バックアップしないスレッドの分 ${skipped} 個`)
}
function autoBackup() {
  if (!BACKUP_DIR) return
  try {
    mkdirSync(BACKUP_DIR, { recursive: true })
    syncUploads()
    const today = ymd()
    const files = readdirSync(BACKUP_DIR).filter(f => /^board-\d{8}-\d{4}\.zip$/.test(f))
    if (!files.some(f => f.startsWith(`board-${today}-`))) {
      if (saveTimer) return // 保存待ちの間は次の機会にする
      const now = new Date()
      const out = join(BACKUP_DIR, `board-${today}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}.zip`)
      // Windows 10 以降に入っている tar (bsdtar)。-a で拡張子から zip にする
      const r = Bun.spawnSync(['tar', '-a', '-c', '-f', out, '--exclude', '*.tmp', '--exclude', 'login-once.json', '--exclude', 'data/uploads', '-C', import.meta.dir, 'data', 'config.json'], { stdout: 'pipe', stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(`tar の終了コード ${r.exitCode}: ${r.stderr.toString().trim()}`)
      log(`[backup] 作りました: ${out} (${Math.round(statSync(out).size / 1024)} KB)`)
      backupFailedDay = ''
    }
    if (BACKUP_KEEP_DAYS > 0) {
      const limit = Date.now() - BACKUP_KEEP_DAYS * DAY
      for (const f of files) {
        const p = join(BACKUP_DIR, f)
        if (statSync(p).mtimeMs < limit) { unlinkSync(p); log(`[backup] 古いものを消しました: ${f}`) }
      }
    }
  } catch (e) {
    // E: が外れているときなどは毎時失敗するので、記録は1日1回にする
    if (backupFailedDay !== ymd()) { backupFailedDay = ymd(); log(`[backup] 失敗しました (${BACKUP_DIR}): ${errText(e)}`) }
  }
}
setTimeout(autoBackup, 60_000)
setInterval(autoBackup, 3_600_000)

function addMessage(thread: string, author: Author, kind: Kind, text: string, meta?: Record<string, string>, machine?: string) {
  const t = upsertThread(thread, { archived: false, archivedAt: 0 })
  t.updated = Date.now()
  const m: Msg = { seq: ++state.seq, thread, author, kind, text: String(text).slice(0, 20_000), ts: Date.now(), meta, ...(machine ? { machine } : {}) }
  state.messages.push(m)
  // 止まった印 (ログイン切れ・上限など。hook.ts の StopFailure が meta.alert を付ける)。次に Claude が書くか応答が終われば消す
  if (author === 'hook' && meta?.alert) { t.alert = meta.alert; t.alertSeq = m.seq }
  else if (t.alert && (author === 'claude' || author === 'hook')) { delete t.alert; delete t.alertSeq }
  goneThreads.delete(thread)
  dirtyThreads.add(thread)
  const n = (threadCount.get(thread) ?? 0) + 1
  if (n > MAX_MESSAGES) {
    const i = state.messages.findIndex(x => x.thread === thread)
    state.messages.splice(i, 1)
    threadCount.set(thread, n - 1)
  } else threadCount.set(thread, n)
  save()
  return m
}

// コマンドの実行係とジョブ (メモリだけに持つ。実行係は2秒ごとに来るので、サーバーを再起動してもすぐ戻る)
type CommandInfo = { name: string; description: string }
type Runner = { name: string; host: string; commands: CommandInfo[]; lastSeen: number }
type Job = { id: string; command: string; runner: string; thread: string; status: 'queued' | 'running' | 'done' | 'failed'; created: number; started?: number }
const COMMAND_THREAD = 'commands'
const runners: Record<string, Runner> = {}
const jobs: Job[] = []
const commandsView = () => Object.values(runners).flatMap(r =>
  r.commands.map(c => ({ ...c, runner: r.name, online: Date.now() - r.lastSeen < ONLINE_MS })))
// 実行係が持っていったまま返事のないジョブは、10分で失敗扱いにする
setInterval(() => {
  for (const j of jobs) if (j.status === 'queued' && Date.now() - j.created > 60_000) {
    j.status = 'failed'
    addMessage(j.thread, 'system', 'notice', `❌ /${j.command} を ${j.runner} の実行係が受け取りませんでした（止まっている可能性があります）`)
  }
  for (const j of jobs) if (j.status === 'running' && Date.now() - (j.started ?? 0) > 600_000) {
    j.status = 'failed'
    addMessage(j.thread, 'system', 'notice', `❌ /${j.command} の結果が返ってきませんでした（${j.runner}）`)
  }
}, 30_000)

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

// 文字コードを必ず付ける (付けないと iPhone の Chrome がページではなくファイルとして保存することがある)
const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...extra } })
const text = (body: string, status: number) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
const AUTH_COOKIE = (tok: string) => `board_token=${encodeURIComponent(tok)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`
// 画面に入れるのは画面用の token だけ
const screenOk = (tok: string) => whoIs(tok)?.role === 'user'
// 1回だけ使えるリンク。`bun once.ts` で data/login-once.json に作る。使うと消える
//  - 画面のログイン: /?once=コード            (machine なし)
//  - マシンの設定の受け取り: /config?once=コード (machine あり。そのマシンの config.json をダウンロードさせる)
type Once = { code: string; expires: number; machine?: string }
const ONCE_FILE = join(DATA_DIR, 'login-once.json')
function useOnce(code: string, forMachine: boolean): Once | null {
  if (!code) return null
  try {
    const raw = JSON.parse(readFileSync(ONCE_FILE, 'utf8'))
    const list: Once[] = (Array.isArray(raw) ? raw : [raw]).filter(o => Date.now() < o.expires)
    const hit = list.find(o => o.code === code && !!o.machine === forMachine)
    const rest = list.filter(o => o !== hit)
    if (rest.length) writeFileSync(ONCE_FILE, JSON.stringify(rest)); else unlinkSync(ONCE_FILE)
    return hit ?? null
  } catch { return null }
}
const LOGIN_PAGE = (err = '') => `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(APP_NAME)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,"Hiragino Sans","Yu Gothic UI",sans-serif;background:#f6f6f4;color:#1f1f1d}
@media (prefers-color-scheme:dark){body{background:#1c1c1a;color:#ecebe6}}
form{display:grid;gap:10px;width:min(340px,90vw)}input,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #bbb}
input{display:block;width:100%;box-sizing:border-box;margin-top:4px}
button{background:#c96442;border-color:#c96442;color:#fff}.err{color:#c0392b}</style></head><body>
<form method="post" action="/login"><h1 style="font-size:18px;margin:0">${esc(APP_NAME)}</h1>
<label>token（config.json の token）<input name="token" type="password" autocomplete="current-password" required autofocus></label>
${err ? `<div class="err">${err}</div>` : ''}<button>開く</button></form></body></html>`

// ── token の種類 ──
// user: 画面用。全部できる / machine: そのマシンのスレッドだけ。投稿者は自分 (claude/hook/system) に固定
// legacy: 移行用の以前の共有 token。プライベート以外を今までどおり読み書きできるが、コマンドは送れない
type Who = { role: 'user' } | { role: 'legacy' } | { role: 'machine'; name: string }
const USER_TOKEN = cfg.userToken || (cfg.machines ? '' : cfg.token) // 分離前の設定なら、今の token を画面用として扱う
const LEGACY_TOKEN = cfg.userToken || cfg.machines ? (cfg.legacyToken ?? '') : ''
const MACHINES = cfg.machines ?? {}
// config.json の machines が書き換わったら (once.ts --new-machine など)、再起動しなくても読み直す
let cfgSeen = 0, cfgMtime = (() => { try { return statSync(configPath()).mtimeMs } catch { return 0 } })()
function reloadMachines() {
  if (Date.now() - cfgSeen < 2000) return
  cfgSeen = Date.now()
  try {
    const t = statSync(configPath()).mtimeMs
    if (t === cfgMtime) return
    cfgMtime = t
    const m = loadConfig().machines ?? {}
    for (const k of Object.keys(MACHINES)) if (!m[k]) delete MACHINES[k]
    Object.assign(MACHINES, m)
    log(`[config] machines を読み直しました: ${Object.keys(MACHINES).join(',')}`)
  } catch (e) { log(`[config] 読み直しに失敗: ${errText(e)}`) }
}
const SHARED = new Set(cfg.sharedThreads ?? [])
function tokenOf(req: Request) {
  const h = req.headers.get('x-board-token')
  if (h) return h
  const c = (req.headers.get('cookie') ?? '').split(/;\s*/).find(x => x.startsWith('board_token='))
  return c ? decodeURIComponent(c.slice('board_token='.length)) : ''
}
function whoIs(tok: string): Who | null {
  if (!tok) return null
  if (USER_TOKEN && tok === USER_TOKEN) return { role: 'user' }
  for (const [name, m] of Object.entries(MACHINES)) if (m.token && tok === m.token) return { role: 'machine', name }
  if (LEGACY_TOKEN && tok === LEGACY_TOKEN) return { role: 'legacy' }
  return null
}
const who = (req: Request) => whoIs(tokenOf(req))
// スレッドの持ち主のマシン: 作ったマシン、なければ PC 名から
function ownerOf(t: Thread) {
  if (t.machine) return t.machine
  for (const [name, m] of Object.entries(MACHINES)) if (t.host && m.hosts?.some(h => h.toLowerCase() === t.host!.toLowerCase())) return name
  return undefined
}
// 🙋 待ち: あなたの返事を待っている投稿の一覧 (画面の「待ち」に出す)
// ・🔐 承認 (permission): yes/no の返事も、その後のセッションの投稿もまだ無いもの (ターミナルで答えた場合は後の投稿で消える)
// ・お願い (meta.ask): セッションが質問・選択・操作のお願いとして書いたもの。そのスレッドにあなたが書き込むまで
// ・【返事待ち】と書いた投稿も「お願い」と同じに扱う (印を付けられない古い部品のセッション向け)
// ・手で入れたもの (waitAdd、投稿の 🙋 ボタン): ✓ で消すまで
// ・自動の拾い上げ (auto): スレッドの最後のセッションの投稿が質問・お願いで終わっていて、10 分たっても返事が無いもの
// ✓ で消したもの (waitDone) は出さない
function waitsView() {
  const done = new Set(state.waitDone)
  const lastUser: Record<string, number> = {}, lastClaude: Record<string, number> = {}
  for (const m of state.messages) {
    if (m.author === 'user') lastUser[m.thread] = m.seq
    else if (m.author === 'claude' && m.kind !== 'permission') lastClaude[m.thread] = m.seq
  }
  const out: { seq: number; thread: string; kind: 'perm' | 'ask' | 'pin' | 'auto' | 'alert'; text: string; ts: number }[] = []
  const added = new Set(state.waitAdd), lastChat: Record<string, Msg> = {}
  for (const m of state.messages) if (m.author === 'claude' && m.kind === 'chat') lastChat[m.thread] = m
  const QRE = /([？?]|ますか|でしょうか|ませんか|ください|下さい|お願いします|どうしますか|いいですか|よいですか|教えて)[。！!）)：:\s]*$/
  for (const m of state.messages) {
    if (done.has(m.seq) || !state.threads[m.thread]) continue
    if (added.has(m.seq)) { out.push({ seq: m.seq, thread: m.thread, kind: 'pin', text: m.text.slice(0, 300), ts: m.ts }); continue }
    if (state.threads[m.thread].alertSeq === m.seq) { out.push({ seq: m.seq, thread: m.thread, kind: 'alert', text: m.text.slice(0, 300), ts: m.ts }); continue }
    if (m.kind === 'permission' && m.meta?.request_id) {
      const re = new RegExp('^(y|yes|n|no)\\s+' + m.meta.request_id + '$', 'i')
      const answered = state.messages.some(x => x.thread === m.thread && x.seq > m.seq && x.author === 'user' && re.test(x.text.trim()))
      if (!answered && !((lastClaude[m.thread] ?? 0) > m.seq)) out.push({ seq: m.seq, thread: m.thread, kind: 'perm', text: m.text.slice(0, 300), ts: m.ts })
    } else if ((m.meta?.ask || (m.author === 'claude' && m.text.includes('【返事待ち】'))) && m.author === 'claude' && !((lastUser[m.thread] ?? 0) > m.seq)) {
      out.push({ seq: m.seq, thread: m.thread, kind: 'ask', text: m.text.slice(0, 300), ts: m.ts })
    } else if (lastChat[m.thread] === m && !state.threads[m.thread].room && Date.now() - m.ts >= 10 * 60_000 && !((lastUser[m.thread] ?? 0) > m.seq)) {
      // 最後の 5 行だけ見る (長い報告の途中の「？」で拾わないように)。「〜できますか：」の後に箇条書きが続く形も拾う
      const tail = m.text.trim().split('\n').slice(-5).map(l => l.replace(/[*_`]+/g, '').trim())
      if (tail.some(l => QRE.test(l))) out.push({ seq: m.seq, thread: m.thread, kind: 'auto', text: m.text.slice(0, 300), ts: m.ts })
    }
  }
  return out
}

function canAccess(w: Who, t: Thread | undefined, id?: string) {
  if (w.role === 'user') return true
  if (!t) return w.role === 'legacy' || !!id // まだないスレッドは作れる (作った人が持ち主になる)
  if (w.role === 'legacy') return !t.private
  return ownerOf(t) === w.name || (SHARED.has(t.id) && !t.private)
}

// マシン間の伝言: 同じグループのマシン同士だけ (既定 home)
const groupOf = (name: string) => MACHINES[name]?.group ?? 'home'
// プロファイルの指示の文。セッションには「あなた」の書き込みとして届く
const profileText = (pf: Profile) => `会話プロファイル「${pf.name}」\n` + pf.rules.split('\n').map(x => x.trim()).filter(Boolean).map(x => '- ' + x.replace(/^[-・*]\s*/, '')).join('\n')
function profileMsg(pf: Profile | null, updated = false) {
  if (!pf) return '🎭 会話プロファイルを外しました。これまでのプロファイルの話し方の指示はやめて、ふだんの話し方に戻してください。返事は短くて大丈夫です。'
  return `🎭 会話プロファイル「${pf.name}」${updated ? 'の中身を変えました' : 'を付けました'}。これからの返事（掲示板・ターミナルとも）は、次の話し方でお願いします。` +
    `作業の正確さや安全のルールはそのままです。前のプロファイルの指示があれば、こちらに置き換えてください。返事は短くて大丈夫です。\n` + profileText(pf)
}
const isOnline = (t: Thread) => !!t.lastSeen && Date.now() - t.lastSeen < ONLINE_MS
// 伝言を送れる相手 (接続中・プライベートでない・同じグループのマシンのセッション)
function dmTargets(from: string) {
  return Object.values(state.threads).filter(t => {
    const o = ownerOf(t)
    return o && MACHINES[o] && isOnline(t) && !t.private && !SHARED.has(t.id) && groupOf(o) === groupOf(from)
  })
}

// 一斉送信の宛先: 各マシンのセッションのスレッド (アーカイブ・共有スレッドは除く)。
// グループ: '__all' 全部 / '__g:<group>' マシンのグループ (home・office) / それ以外は画面で作ったグループ
function bcCandidates() {
  return Object.values(state.threads).filter(t => { const o = ownerOf(t); return o && MACHINES[o] && !t.archived && !SHARED.has(t.id) })
}
function bcGroupName(g: string) {
  if (g === '__all') return '全部'
  if (g.startsWith('__g:')) return ({ home: '自宅', office: '会社' } as Record<string, string>)[g.slice(4)] ?? g.slice(4)
  return state.groups.find(x => x.id === g)?.name
}
function bcResolve(g: string) {
  const c = bcCandidates()
  if (g === '__all') return c
  if (g.startsWith('__g:')) return c.filter(t => groupOf(ownerOf(t)!) === g.slice(4))
  const grp = state.groups.find(x => x.id === g)
  if (!grp) return null
  return c.filter(t => grp.members.includes('m:' + ownerOf(t)) || grp.members.includes('t:' + t.id))
}

// チャット部屋: あなたが画面で作るスレッド (ID は room-…)。参加者は 'm:マシン名' (そのマシンのセッション全部) か 't:スレッドID'。
// グループ (自宅・会社) の壁は越えるが、越えるのはあなたが選んだ参加者のあいだだけ。
// 部屋への書き込みは、参加しているセッションのスレッドにも書き写して届ける:
//  - あなたの書き込み → 各スレッドに user の書き込み (先頭に「［部屋「名前」］」)。セッションには普段の書き込みとして届く
//  - セッションの書き込み → 各スレッドに kind 'dm' (meta.dm = in, from_thread = 部屋の ID)。返事は send_machine_message の to に部屋の ID
function roomMembers(room: Thread) {
  const mem = room.room?.members ?? []
  return bcCandidates().filter(t => !t.room && (mem.includes('m:' + ownerOf(t)) || mem.includes('t:' + t.id)))
}
const roomName = (room: Thread) => room.title.replace(/^💬\s*/, '')
const bareTitle = (t: Thread) => t.title.replace(/^\[[^\]]+\]\s*/, '')
function roomPost(room: Thread, text: string, from: { machine?: string; thread?: Thread } = {}) {
  const name = roomName(room)
  const msg = from.machine
    ? addMessage(room.id, 'claude', 'chat', text, { room_from: from.machine, room_from_title: from.thread ? bareTitle(from.thread) : '' }, from.machine)
    : addMessage(room.id, 'user', 'chat', text)
  for (const t of roomMembers(room)) {
    if (from.thread && t.id === from.thread.id) continue
    if (from.machine) {
      const ft = from.thread ? bareTitle(from.thread) : ''
      addMessage(t.id, 'claude', 'dm', `📨 ${from.machine}（部屋「${name}」の ${ft}）から\n${text}`,
        { dm: 'in', from: from.machine, from_thread: room.id, from_title: `部屋「${name}」・${ft}`, room: room.id }, from.machine)
    } else {
      addMessage(t.id, 'user', 'chat', `［部屋「${name}」］\n${text}`, { room: room.id, room_title: name })
    }
  }
  return msg
}

const threadsView = (w: Who) =>
  Object.values(state.threads).filter(t => canAccess(w, t))
    .map(t => ({ ...t, owner: ownerOf(t), online: !!t.lastSeen && Date.now() - t.lastSeen < ONLINE_MS, shared: SHARED.has(t.id) }))

Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    reloadMachines()
    const url = new URL(req.url)
    const p = url.pathname

    // 画面: ?token=... で開くか、フォームに token を入れると Cookie に保存される。
    // 他のアプリのリンクから開いても Cookie が送られるよう SameSite=Lax にし、転送はせずその場でページを返す
    // (転送先のアドレスバーの token は、ページ側のスクリプトで消す)
    if (req.method === 'GET' && p === '/') {
      const once = url.searchParams.get('once')
      if (once !== null) {
        if (!USER_TOKEN || !useOnce(once, false)) return html(LOGIN_PAGE('このリンクは使えません（使用済みか期限切れ）'), 401)
        return html(PAGE, 200, { 'set-cookie': AUTH_COOKIE(USER_TOKEN) })
      }
      const qt = url.searchParams.get('token')
      if (qt !== null) {
        if (!screenOk(qt)) return html(LOGIN_PAGE('token が違います'), 401)
        return html(PAGE, 200, { 'set-cookie': AUTH_COOKIE(qt) })
      }
      if (!screenOk(tokenOf(req))) return html(LOGIN_PAGE(), 401)
      return html(PAGE)
    }
    // マシンの config.json を 1 回だけ渡す。url はこのリンクを開いたアドレスにする
    if (req.method === 'GET' && p === '/config') {
      const o = useOnce(url.searchParams.get('once') ?? '', true)
      const m = o?.machine ? MACHINES[o.machine] : undefined
      if (!o || !m) return text('このリンクは使えません（使用済みか期限切れ）', 401)
      const body = JSON.stringify({ url: `${url.protocol}//${req.headers.get('host') ?? url.host}`, token: m.token, name: o.machine }, null, 2) + '\n'
      return new Response(body, { headers: {
        'content-type': 'application/octet-stream', 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="config.json"',
      } })
    }
    // インストーラー: irm "<url>/install.ps1?once=コード" | iex 。once なしは今の config.json の token で更新だけ。
    // スクリプト自体に秘密は無い (once はここでは使わず、スクリプトが /config で使う)
    if (req.method === 'GET' && p === '/install.ps1') {
      const once = (url.searchParams.get('once') ?? '').replace(/[^A-Za-z0-9_-]/g, '')
      const base = `${url.protocol}//${req.headers.get('host') ?? url.host}`
      const f = Bun.file(join(import.meta.dir, 'install.ps1'))
      if (!(await f.exists())) return text('not found', 404)
      const body = (await f.text()).replace(/^\uFEFF/, '').replaceAll('__BASE__', base).replaceAll('__ONCE__', once)
      return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
    }
    if (req.method === 'POST' && p === '/login') {
      const form = await req.formData().catch(() => null)
      const tok = String(form?.get('token') ?? '')
      if (!screenOk(tok)) return html(LOGIN_PAGE('token が違います'), 401)
      return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': AUTH_COOKIE(tok) } })
    }

    const w = who(req)

    // 添付ファイルの配信 (認証つき)。画像以外は必ずダウンロードとして渡す (ページとして開かせない)
    // マシンの token では、自分が読めるスレッドに貼られたファイルだけ取れる
    const fm = p.match(/^\/files\/([A-Za-z0-9_-]+\.([A-Za-z0-9]{1,10}))$/)
    if (fm && req.method === 'GET') {
      if (!w) return text('unauthorized', 401)
      if (w.role !== 'user') {
        const owner = state.messages.find(x => x.meta?.image === fm[1] || x.meta?.attach === fm[1])
        if (!owner || !canAccess(w, state.threads[owner.thread])) return text('not found', 404)
      }
      const file = Bun.file(join(UPLOAD_DIR, fm[1]))
      if (!(await file.exists())) return text('not found', 404)
      const isImg = ['jpg', 'png', 'gif', 'webp', 'heic'].includes(fm[2]) && !url.searchParams.has('dl')
      const orig = (url.searchParams.get('name') ?? fm[1]).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120)
      const headers: Record<string, string> = { 'cache-control': 'private, max-age=31536000', 'x-content-type-options': 'nosniff' }
      if (!isImg) {
        headers['content-type'] = 'application/octet-stream'
        headers['content-disposition'] = `attachment; filename="${orig.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(orig)}`
      }
      return new Response(file, { headers })
    }

    // ユーザーアイコンの画像 (認証つき。ファイル名は差し替えのたびに変わるので長くキャッシュしてよい)
    const am = p.match(/^\/avatars\/([A-Za-z0-9_-]+\.(png|jpg|gif|webp))$/)
    if (am && req.method === 'GET') {
      if (!w) return text('unauthorized', 401)
      if (!Object.values(state.avatars).includes(am[1])) return text('not found', 404)
      const file = Bun.file(join(AVATAR_DIR, am[1]))
      if (!(await file.exists())) return text('not found', 404)
      return new Response(file, { headers: { 'cache-control': 'private, max-age=31536000', 'x-content-type-options': 'nosniff' } })
    }

    // 標準アイコンのライブラリ (avatar-lib/ の png。tools/make-avatar-lib.ts で作る。自分で png を置いても出る)
    const lm = p.match(/^\/avatar-lib\/([A-Za-z0-9_.-]+\.png)$/)
    if (lm && req.method === 'GET') {
      if (!w || w.role !== 'user') return text('unauthorized', 401)
      const file = Bun.file(join(AVATAR_LIB, lm[1]))
      if (!(await file.exists())) return text('not found', 404)
      return new Response(file, { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' } })
    }

    // マイ・アイコン (画面からだけ): 標準アイコンのライブラリに自分の画像を足す / 消す。名前は my- で始まる (消せるのはこれだけ)
    // 足す: POST /api/avatar-lib (multipart の file。画面で 256px の PNG にしてから送る)  消す: POST /api/avatar-lib/<名前>/delete
    if (req.method === 'POST' && p === '/api/avatar-lib') {
      if (!w || w.role !== 'user') return json({ error: 'forbidden' }, 403)
      const form = await req.formData().catch(() => null)
      const f = form?.get('file')
      if (!(f instanceof File) || !f.size) return json({ error: '画像がありません' }, 400)
      if (f.type !== 'image/png') return json({ error: 'PNG にしてください' }, 400)
      if (f.size > 1024 * 1024) return json({ error: '大きすぎます (最大 1MB)' }, 413)
      mkdirSync(AVATAR_LIB, { recursive: true })
      const name = `my-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}.png`
      await Bun.write(join(AVATAR_LIB, name), f)
      return json({ name, avatarLib: avatarLib() })
    }
    const ld = p.match(/^\/api\/avatar-lib\/(my-[A-Za-z0-9_-]+\.png)\/delete$/)
    if (ld && req.method === 'POST') {
      if (!w || w.role !== 'user') return json({ error: 'forbidden' }, 403)
      try { unlinkSync(join(AVATAR_LIB, ld[1])) } catch {}
      for (const [k, v] of Object.entries(state.presAvatars)) if (v === ld[1]) delete state.presAvatars[k]
      save()
      return json({ avatarLib: avatarLib(), presAvatars: state.presAvatars })
    }

    // 最新の claude-board.js を配る (マシンの token か画面の token で)。各マシンはこれで差し替えて更新する
    if (req.method === 'GET' && (p === '/dist/claude-board.js' || p === '/dist/bun.exe')) {
      if (!w || w.role === 'legacy') return text('unauthorized', 401)
      const name = p.slice('/dist/'.length)
      const file = Bun.file(join(import.meta.dir, 'dist', name))
      if (!(await file.exists())) return text('not found', 404)
      return new Response(file, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${name}"` } })
    }

    if (!p.startsWith('/api/')) return text('not found', 404)
    if (!w) return json({ error: 'unauthorized' }, 401)
    const isUser = w.role === 'user'
    const forbidden = () => json({ error: 'forbidden' }, 403)
    // 投稿者はサーバーが token から決める。画面 (と移行中の以前の token) 以外は「あなた」を名乗れない
    const authorFor = (asked: unknown, dflt: Author): Author => {
      const a = ['user', 'claude', 'hook', 'system'].includes(asked as string) ? asked as Author : dflt
      return !isUser && a === 'user' ? 'claude' : a
    }
    // 投稿したマシン (アイコン用)。画面と以前の token からの投稿には付けない
    const mname = w.role === 'machine' ? w.name : undefined
    // スレッドを作るとき、マシンの token なら持ち主を記録する
    const claim = (id: string) => { if (w.role === 'machine' && !state.threads[id]?.machine && !ownerOf(state.threads[id] ?? ({} as Thread))) upsertThread(id, { machine: w.name }) }

    // 添付 (multipart: file を 1 つ以上、text は任意)。JSON として読む前に処理する
    const um = p.match(/^\/api\/threads\/([^/]+)\/upload$/)
    if (um && req.method === 'POST') {
      const id = decodeURIComponent(um[1])
      if (!canAccess(w, state.threads[id], id)) return forbidden()
      const form = await req.formData().catch(() => null)
      const files = (form?.getAll('file') ?? []).filter((x): x is File => x instanceof File && x.size > 0)
      if (!files.length) return json({ error: 'file required' }, 400)
      for (const f of files) {
        if (f.size > MAX_UPLOAD) return json({ error: `大きすぎます (最大 ${MAX_UPLOAD / 1024 / 1024}MB)` }, 413)
      }
      mkdirSync(UPLOAD_DIR, { recursive: true })
      const text = String(form?.get('text') ?? '')
      const author = authorFor(form?.get('author') ?? 'user', 'user')
      claim(id)
      const out: Msg[] = []
      for (const [i, f] of files.entries()) {
        // 画像は画面に表示し、それ以外はダウンロード用のファイルとして置く。保存名は推測できない名前にする
        const img = IMAGE_EXT[f.type]
        const orig = String(f.name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120)
        const ext = img ?? (orig.match(/\.([A-Za-z0-9]{1,10})$/)?.[1].toLowerCase() || 'bin')
        const name = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}.${ext}`
        await Bun.write(join(UPLOAD_DIR, name), f)
        const meta: Record<string, string> = img
          ? { image: name, file: join(UPLOAD_DIR, name), name: orig }
          : { attach: name, file: join(UPLOAD_DIR, name), name: orig, size: String(f.size) }
        out.push(addMessage(id, author, 'chat', i === 0 ? text : '', meta, mname))
      }
      return json(out)
    }

    // ユーザーアイコンの差し替え (画面からだけ)。キーはマシン名か '__user'。
    // multipart の file で画像を置き換える。file なしで送ると元の (頭文字の) アイコンに戻す
    const avm = p.match(/^\/api\/avatars\/([^/]+)$/)
    if (avm && req.method === 'POST') {
      if (!isUser) return forbidden()
      const key = decodeURIComponent(avm[1])
      if (key !== '__user' && !MACHINES[key] && !(key.startsWith('t:') && state.threads[key.slice(2)])) return json({ error: 'unknown machine' }, 404)
      const form = await req.formData().catch(() => null)
      const f = form?.get('file')
      const old = state.avatars[key]
      if (f instanceof File && f.size > 0) {
        const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[f.type]
        if (!ext) return json({ error: 'png / jpg / gif / webp の画像にしてください' }, 400)
        if (f.size > 2 * 1024 * 1024) return json({ error: '大きすぎます (最大 2MB)' }, 413)
        mkdirSync(AVATAR_DIR, { recursive: true })
        const name = `${crypto.randomUUID().slice(0, 12)}.${ext}`
        await Bun.write(join(AVATAR_DIR, name), f)
        state.avatars[key] = name
      } else {
        delete state.avatars[key]
      }
      if (old) { try { unlinkSync(join(AVATAR_DIR, old)) } catch {} }
      save()
      return json({ avatars: state.avatars })
    }

    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}

    // プレゼンモードで使うアイコン (画面からだけ): { key, file } で標準アイコン (avatar-lib/) を指定。file が空なら頭文字に戻す
    if (req.method === 'POST' && p === '/api/pres-avatars') {
      if (!isUser) return forbidden()
      const key = String(body.key ?? '')
      if (key !== '__user' && !MACHINES[key] && !(key.startsWith('t:') && state.threads[key.slice(2)])) return json({ error: 'unknown machine' }, 404)
      const f = String(body.file ?? '')
      if (f && !avatarLib().includes(f)) return json({ error: '標準アイコンにありません' }, 400)
      if (f) state.presAvatars[key] = f; else delete state.presAvatars[key]
      save()
      return json({ presAvatars: state.presAvatars })
    }

    // 画面用: 差分取得
    if (req.method === 'GET' && p === '/api/state') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const msgs = state.messages.filter(m => m.seq > after && canAccess(w, state.threads[m.thread])).slice(-1000)
      return json({ seq: state.seq, role: w.role, threads: threadsView(w), todos: state.todos, messages: msgs, commands: isUser ? commandsView() : [],
        avatars: state.avatars, machines: isUser ? Object.keys(MACHINES) : [], anchors: isUser ? state.anchors : [], quick: isUser ? state.quick : [], avatarLib: isUser ? avatarLib() : [], presAvatars: isUser ? state.presAvatars : {},
        groups: isUser ? state.groups : [], mgroups: isUser ? Object.fromEntries(Object.keys(MACHINES).map(n => [n, groupOf(n)])) : {},
        broadcasts: isUser ? state.broadcasts : [], waits: isUser ? waitsView() : [], ttsCfg: isUser ? state.ttsCfg : null, profiles: isUser ? state.profiles : [] })
    }

    // 読み上げ (画面からだけ): このサーバーの PC の VOICEVOX エンジンに音声を作らせて返す。
    // GET /api/tts/speakers → { ok, speakers:[{id,name,style}] } (エンジンが動いていなければ ok:false で、画面はブラウザの声を使う)
    // POST /api/tts { text, speaker } → audio/wav
    // 会話プロファイル (画面からだけ作る): 口調・性格の指示と、読み上げの声・速さ。スレッド (セッション) に割り当てる。
    // 割り当て・中身の変更・外したときは、そのスレッドに「あなた」の書き込みとして指示を書く (Channel がセッションに届ける)
    if (req.method === 'POST' && p === '/api/profiles/save') {
      if (!isUser) return forbidden()
      const b = body as any
      const name = String(b.name ?? '').trim().slice(0, 40)
      if (!name) return json({ error: 'name required' }, 400)
      const rules = String(b.rules ?? '').replace(/\r/g, '').trim().slice(0, 4000)
      const voice = Number.isInteger(b.voice) ? b.voice as number : null
      const speed = typeof b.speed === 'number' && b.speed >= 0.5 && b.speed <= 3 ? b.speed : null
      let pf = state.profiles.find(x => x.id === b.id)
      const changed = !!pf && (pf.rules !== rules || pf.name !== name)
      if (pf) Object.assign(pf, { name, rules, voice, speed })
      else { pf = { id: 'pf' + Date.now().toString(36), name, rules, voice, speed }; state.profiles.push(pf) }
      if (changed) for (const t of Object.values(state.threads)) if (t.profile === pf.id && !t.archived) addMessage(t.id, 'user', 'chat', profileMsg(pf, true))
      save()
      return json({ profiles: state.profiles, id: pf.id })
    }
    if (req.method === 'POST' && p === '/api/profiles/delete') {
      if (!isUser) return forbidden()
      state.profiles = state.profiles.filter(x => x.id !== body.id)
      for (const t of Object.values(state.threads)) if (t.profile && t.profile === body.id) { delete t.profile; if (!t.archived) addMessage(t.id, 'user', 'chat', profileMsg(null)) }
      save()
      return json({ profiles: state.profiles })
    }
    // 読み上げ (画面からだけ): このセッションの返事を読み上げるか。サーバーに持つので、どの端末でも同じ (音を出すかは端末の 🔊)
    const spm = p.match(/^\/api\/threads\/([^/]+)\/speak$/)
    if (spm && req.method === 'POST') {
      if (!isUser) return forbidden()
      const t = state.threads[decodeURIComponent(spm[1])]
      if (!t) return json({ error: 'not found' }, 404)
      if (body.speak) t.speak = true; else delete t.speak
      save()
      return json(t)
    }
    const pfm = p.match(/^\/api\/threads\/([^/]+)\/profile$/)
    if (pfm) {
      const id = decodeURIComponent(pfm[1])
      const t = state.threads[id]
      if (!t) return json({ error: 'not found' }, 404)
      // セッション (そのスレッドのマシン) は起動時に自分のプロファイルを読む
      if (req.method === 'GET') {
        if (!canAccess(w, t, id)) return forbidden()
        const pf = state.profiles.find(x => x.id === t.profile)
        return json({ profile: pf ?? null, text: pf ? profileText(pf) : '' })
      }
      if (req.method === 'POST') {
        if (!isUser) return forbidden()
        if (t.room) return json({ error: 'room' }, 400)
        const pf = body.profile ? state.profiles.find(x => x.id === body.profile) : undefined
        if (body.profile && !pf) return json({ error: 'unknown profile' }, 404)
        const same = (t.profile ?? '') === (pf?.id ?? '')
        if (same && !(body.resend && pf)) return json(t)
        if (pf) { t.profile = pf.id; t.speak = true } else delete t.profile // 付けたら読み上げもオンにする (🗣 で止められる)
        addMessage(id, 'user', 'chat', profileMsg(pf ?? null))
        save()
        return json(t)
      }
    }
    if (req.method === 'POST' && p === '/api/tts/config') {
      if (!isUser) return forbidden()
      const b = body as Partial<TtsCfg>
      const paren = b.paren === 'strip' || b.paren === 'keep' ? b.paren : 'drop'
      const words = (Array.isArray(b.words) ? b.words : []).map(w => ({ from: String(w?.from ?? '').trim().slice(0, 100), to: String(w?.to ?? '').trim().slice(0, 200) })).filter(w => w.from).slice(0, 500)
      state.ttsCfg = { paren, abc: b.abc !== false, words }
      save()
      return json({ ttsCfg: state.ttsCfg })
    }
    // アクセント辞書 (VOICEVOX のユーザー辞書をそのまま使う。エンジン側に保存され、全端末で効く)
    // GET → { ok, words:[{uuid,surface,pronunciation,accent_type}] } / POST { uuid?, surface, pronunciation, accent_type } / POST /delete { uuid }
    if (p === '/api/tts/dict' || p === '/api/tts/dict/delete') {
      if (!isUser) return forbidden()
      try {
        if (req.method === 'GET') {
          const d = (await (await fetch(VOICEVOX + '/user_dict', { signal: AbortSignal.timeout(3000) })).json()) as Record<string, { surface: string; pronunciation: string; accent_type: number }>
          return json({ ok: true, words: Object.entries(d).map(([uuid, w]) => ({ uuid, surface: w.surface, pronunciation: w.pronunciation, accent_type: w.accent_type })) })
        }
        const b = body as { uuid?: string; surface?: string; pronunciation?: string; accent_type?: number }
        const uuid = /^[0-9a-f-]{36}$/i.test(String(b.uuid ?? '')) ? String(b.uuid) : ''
        if (p === '/api/tts/dict/delete') {
          if (!uuid) return json({ error: 'uuid' }, 400)
          const r = await fetch(`${VOICEVOX}/user_dict_word/${uuid}`, { method: 'DELETE', signal: AbortSignal.timeout(5000) })
          return r.ok ? json({ ok: true }) : json({ error: await r.text() }, 502)
        }
        const q = new URLSearchParams({ surface: String(b.surface ?? '').slice(0, 50), pronunciation: String(b.pronunciation ?? '').slice(0, 100), accent_type: String(Number(b.accent_type) | 0) })
        const r = await fetch(`${VOICEVOX}/user_dict_word${uuid ? '/' + uuid : ''}?${q}`, { method: uuid ? 'PUT' : 'POST', signal: AbortSignal.timeout(5000) })
        return r.ok ? json({ ok: true }) : json({ error: await r.text() }, 400)
      } catch (e) {
        return json({ ok: false, error: (e as Error).message }, req.method === 'GET' ? 200 : 502)
      }
    }
    if (p === '/api/tts/speakers' || p === '/api/tts') {
      if (!isUser) return forbidden()
      try {
        if (req.method === 'GET') {
          const r = await fetch(VOICEVOX + '/speakers', { signal: AbortSignal.timeout(2000) })
          const sp = (await r.json()) as { name: string; styles: { id: number; name: string }[] }[]
          return json({ ok: true, speakers: sp.flatMap(s => s.styles.map(st => ({ id: st.id, name: s.name, style: st.name }))) })
        }
        const b = body as { text?: string; speaker?: number; speed?: number }
        const text = String(b.text ?? '').slice(0, 1000), sp = Number(b.speaker ?? 3) | 0
        if (!text.trim()) return json({ error: 'empty' }, 400)
        const q = await fetch(`${VOICEVOX}/audio_query?speaker=${sp}&text=${encodeURIComponent(text)}`, { method: 'POST', signal: AbortSignal.timeout(20000) })
        if (!q.ok) return json({ error: 'query ' + q.status }, 502)
        const aq = await q.json() as Record<string, unknown>
        aq.speedScale = Math.min(2, Math.max(0.5, Number(b.speed) || 1)) // 話す速さ (画面の選択欄)
        const s = await fetch(`${VOICEVOX}/synthesis?speaker=${sp}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(aq), signal: AbortSignal.timeout(60000) })
        if (!s.ok) return json({ error: 'synthesis ' + s.status }, 502)
        return new Response(await s.arrayBuffer(), { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } })
      } catch (e) {
        return req.method === 'GET' ? json({ ok: false }) : json({ error: (e as Error).message }, 502)
      }
    }

    // チャット部屋を作る・直す (画面からだけ): { id?, name, members }。消すのは普通のスレッドと同じ /delete
    if (req.method === 'POST' && p === '/api/rooms') {
      if (!isUser) return forbidden()
      const name = String(body.name ?? '').trim().slice(0, 60)
      const members = Array.isArray(body.members) ? body.members.map(String).filter((m: string) => /^[mt]:/.test(m)).slice(0, 100) : []
      if (!name) return json({ error: '部屋の名前を入れてください' }, 400)
      let id = String(body.id ?? '')
      if (id && !state.threads[id]?.room) return json({ error: 'not found' }, 404)
      if (!id) id = `room-${Date.now().toString(36)}`
      const t = upsertThread(id, { title: `💬 ${name}`, room: { members } })
      t.updated = Date.now()
      save()
      return json({ id, title: t.title, members: roomMembers(t).map(x => x.id) })
    }

    // 一斉送信のグループ (画面からだけ): { groups: [{ id?, name, members }] } で丸ごと置き換える
    if (req.method === 'POST' && p === '/api/groups') {
      if (!isUser) return forbidden()
      if (!Array.isArray(body.groups)) return json({ error: 'groups がありません' }, 400)
      state.groups = body.groups.slice(0, 50).map((g: any) => ({
        id: /^[a-z0-9]{4,16}$/.test(String(g?.id ?? '')) ? String(g.id) : crypto.randomUUID().replace(/-/g, '').slice(0, 10),
        name: String(g?.name ?? '').trim().slice(0, 40) || 'グループ',
        members: (Array.isArray(g?.members) ? g.members : []).map(String).filter((m: string) => /^[mt]:.{1,200}$/.test(m)).slice(0, 200),
      }))
      save()
      return json({ groups: state.groups })
    }

    // 一斉送信 (画面からだけ): { group, text }。接続中のセッションのスレッドに、あなたの書き込みとして同じ文を入れる
    if (req.method === 'POST' && p === '/api/broadcast') {
      if (!isUser) return forbidden()
      const g = String(body.group ?? ''), textB = String(body.text ?? '').trim()
      if (!textB) return json({ error: '本文がありません' }, 400)
      const targets = bcResolve(g)
      if (!targets) return json({ error: 'グループが見つかりません' }, 404)
      const on = targets.filter(isOnline), off = targets.filter(t => !isOnline(t))
      if (!on.length) return json({ error: '接続中のセッションがありません', missed: off.map(t => t.title) }, 409)
      const id = ++state.bcSeq
      const sent = on.map(t => ({ thread: t.id, title: t.title, seq: addMessage(t.id, 'user', 'chat', textB, { bc: String(id) }).seq }))
      const b: Broadcast = { id, ts: Date.now(), group: g, groupName: bcGroupName(g) ?? g, text: textB.slice(0, 20_000), sent, missed: off.map(t => ({ thread: t.id, title: t.title })) }
      state.broadcasts.push(b)
      if (state.broadcasts.length > 100) state.broadcasts.splice(0, state.broadcasts.length - 100)
      save()
      return json(b)
    }

    // 定型文ボタン (画面からだけ): { items: [...] } で丸ごと置き換える
    if (req.method === 'POST' && p === '/api/quick') {
      if (!isUser) return forbidden()
      if (!Array.isArray(body.items)) return json({ error: 'items がありません' }, 400)
      state.quick = body.items.map((s: unknown) => String(s).trim().slice(0, 200)).filter(Boolean).slice(0, 30)
      save()
      return json({ quick: state.quick })
    }

    // この token は誰か (クライアントが自分の呼び名を知るため)
    if (req.method === 'GET' && p === '/api/me') return json({ role: w.role, name: w.role === 'machine' ? w.name : undefined })

    // 🙋 待ちから手で消す (画面からだけ): { seq }
    if (req.method === 'POST' && p === '/api/wait-done') {
      if (!isUser) return forbidden()
      const n = Number(body.seq)
      if (!Number.isFinite(n)) return json({ error: 'seq required' }, 400)
      // add: true で手で待ちに入れる (🙋 ボタン)。それ以外は待ちから消す (✓)
      if (body.add) { if (!state.waitAdd.includes(n)) state.waitAdd.push(n); state.waitDone = state.waitDone.filter(x => x !== n) }
      else { state.waitAdd = state.waitAdd.filter(x => x !== n); if (!state.waitDone.includes(n)) state.waitDone.push(n) }
      const live = new Set(state.messages.map(m => m.seq))
      state.waitDone = state.waitDone.filter(x => live.has(x))
      state.waitAdd = state.waitAdd.filter(x => live.has(x))
      save()
      return json({ ok: true })
    }

    // アンカー (画面からだけ): { seq, title } で作る。/api/anchors/<id> に { title } で名前を変え、{ delete: true } で消す
    if (req.method === 'POST' && p === '/api/anchors') {
      if (!isUser) return forbidden()
      const msg = state.messages.find(x => x.seq === Number(body.seq))
      if (!msg) return json({ error: '投稿が見つかりません' }, 404)
      const a: Anchor = {
        id: ++state.anchorSeq, seq: msg.seq, thread: msg.thread, threadTitle: state.threads[msg.thread]?.title ?? msg.thread,
        title: String(body.title ?? '').trim().slice(0, 100) || 'アンカー', excerpt: String(msg.text).slice(0, 400) || (msg.meta?.name ?? ''),
        ts: msg.ts, created: Date.now(),
      }
      state.anchors.push(a)
      save()
      return json(a)
    }
    const anm = p.match(/^\/api\/anchors\/(\d+)$/)
    if (anm && req.method === 'POST') {
      if (!isUser) return forbidden()
      const a = state.anchors.find(x => x.id === Number(anm[1]))
      if (!a) return json({ error: 'not found' }, 404)
      if (body.delete) state.anchors = state.anchors.filter(x => x !== a)
      else if (typeof body.title === 'string' && body.title.trim()) a.title = body.title.trim().slice(0, 100)
      save()
      return json({ ok: true })
    }

    // マシン間の伝言: 送れる相手の一覧 (マシンの token だけ。同じグループの接続中のセッション)
    if (req.method === 'GET' && p === '/api/dm/targets') {
      if (w.role !== 'machine') return forbidden()
      const rooms = Object.values(state.threads).filter(t => t.room && !t.archived && roomMembers(t).some(x => ownerOf(x) === w.name))
      return json(dmTargets(w.name).map(t => ({ id: t.id, title: t.title, machine: ownerOf(t) }))
        .concat(rooms.map(t => ({ id: t.id, title: `${t.title}（チャット部屋。参加者全員に届く）`, machine: '部屋' }))))
    }
    // マシン間の伝言を送る: { from: 自分のスレッド, to: スレッド ID かマシン名, text }
    // 受けた側のスレッドに kind 'dm' (meta.dm = in) で書き、送った側のスレッドにも控え (meta.dm = out) を書く
    if (req.method === 'POST' && p === '/api/dm') {
      if (w.role !== 'machine') return forbidden()
      const from = state.threads[String(body.from ?? '')]
      const text = String(body.text ?? '').trim()
      const to = String(body.to ?? '').trim()
      if (!from || ownerOf(from) !== w.name) return json({ error: '送り元のスレッドが、このマシンのものではありません' }, 403)
      if (!text || !to) return json({ error: 'to と text が必要です' }, 400)
      const room = state.threads[to]
      if (room?.room) {
        if (room.archived || !roomMembers(room).some(t => t.id === from.id)) return json({ error: 'この部屋の参加者ではありません' }, 403)
        roomPost(room, text, { machine: w.name, thread: from })
        addMessage(from.id, 'claude', 'dm', `📤 部屋「${roomName(room)}」へ\n${text}`, { dm: 'out', to: '部屋', to_thread: room.id, to_title: roomName(room) }, w.name)
        return json({ to: room.id, title: room.title, machine: '部屋', members: roomMembers(room).length })
      }
      const cands = dmTargets(w.name).filter(t => t.id !== from.id)
      let target = cands.find(t => t.id === to)
      if (!target) {
        const byMachine = cands.filter(t => ownerOf(t)!.toLowerCase() === to.toLowerCase())
        const list = (ts: Thread[]) => ts.map(t => `${t.id}（${ownerOf(t)} / ${t.title}）`).join('、')
        if (byMachine.length === 1) target = byMachine[0]
        else if (byMachine.length > 1) return json({ error: `${to} には接続中のセッションが複数あります。to にスレッド ID を指定してください: ${list(byMachine)}` }, 409)
        else return json({ error: `送れる相手が見つかりません（接続中でない・グループが違う・名前が違う）。送れる相手: ${list(cands) || 'なし'}` }, 404)
      }
      const toMachine = ownerOf(target)!
      const bare = (t: Thread) => t.title.replace(/^\[[^\]]+\]\s*/, '') // 題の先頭の [VM] は名前と重なるので外す
      addMessage(target.id, 'claude', 'dm', `📨 ${w.name}（${bare(from)}）から\n${text}`,
        { dm: 'in', from: w.name, from_thread: from.id, from_title: bare(from) }, w.name)
      addMessage(from.id, 'claude', 'dm', `📤 ${toMachine}（${bare(target)}）へ\n${text}`,
        { dm: 'out', to: toMachine, to_thread: target.id, to_title: bare(target) }, w.name)
      return json({ to: target.id, title: target.title, machine: toMachine })
    }

    // マシンごとの接続状態 (中継が宛先の接続を知るため)。スレッドの中身や名前は返さない
    if (req.method === 'GET' && p === '/api/machines') {
      if (!(isUser || (w.role === 'machine' && MACHINES[w.name]?.relay))) return forbidden()
      const now = Date.now()
      return json(Object.keys(MACHINES).map(name => ({
        name,
        online: Object.values(state.threads).some(t => ownerOf(t) === name && !!t.lastSeen && now - t.lastSeen < ONLINE_MS),
      })))
    }

    // スレッド作成・更新 (Channel 接続時、hook 投稿時)
    if (req.method === 'POST' && p === '/api/threads') {
      if (!body.id) return json({ error: 'id required' }, 400)
      if (!canAccess(w, state.threads[body.id], body.id)) return forbidden()
      claim(body.id)
      const t = upsertThread(body.id, { title: body.title, path: body.path, host: body.host })
      if (body.heartbeat) t.lastSeen = Date.now()
      if (body.offline) t.lastSeen = 0
      save()
      return json(t)
    }

    let m = p.match(/^\/api\/threads\/([^/]+)\/messages$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (!canAccess(w, state.threads[id], id)) return forbidden()
      if (req.method === 'GET') {
        // Channel 用: 自分のスレッドの新着を取得 (取得のたびに接続中扱いにする)
        if (url.searchParams.get('heartbeat') && state.threads[id]) { state.threads[id].lastSeen = Date.now() }
        const after = Number(url.searchParams.get('after') ?? 0)
        const author = url.searchParams.get('author')
        const limit = Number(url.searchParams.get('limit') ?? 200)
        const msgs = state.messages.filter(x => x.thread === id && x.seq > after && (!author || x.author === author))
        return json({ lastSeq: state.seq, messages: limit > 0 ? msgs.slice(0, limit) : [] })
      }
      if (req.method === 'POST') {
        if (!body.text) return json({ error: 'text required' }, 400)
        if (state.threads[id]?.room) {
          if (!isUser) return forbidden() // セッションは send_machine_message で部屋に書く
          return json(roomPost(state.threads[id], String(body.text)))
        }
        const author = authorFor(body.author, 'user')
        let kind: Kind = ['chat', 'status', 'permission', 'notice'].includes(body.kind) ? body.kind : 'chat'
        // 外部からの中継通知 (kind: relay。machines の relay: true のマシンだけ。普通は使わない): 中継を許されたマシンが、共有スレッドに宛先付きで書いたものだけ。
        // ほかのマシンが relay を名乗っても普通の投稿にし、印 (relay / to) も外す (Channel が偽の通知を届けないように)
        let meta = body.meta && typeof body.meta === 'object' ? { ...body.meta } : undefined
        if (body.kind === 'relay' || meta?.relay) {
          const allowed = w.role === 'machine' && MACHINES[w.name]?.relay && SHARED.has(id) && meta?.relay && meta?.to
          if (allowed) kind = 'relay'
          else if (meta && w.role !== 'legacy') { delete meta.relay; delete meta.to } // 以前の token の中継は移行中だけそのまま通す
        }
        body.meta = meta
        // 消されたスレッドに書き込みが来たとき、名前やパスも付けて作り直せるようにする
        if (!state.threads[id] && body.info) upsertThread(id, { title: body.info.title, path: body.info.path, host: body.info.host })
        claim(id)
        return json(addMessage(id, author, kind, body.text, meta, mname))
      }
    }

    // スレッドの書き出し (画面からだけ): 全部の投稿を Markdown にしてダウンロードさせる
    const exm = p.match(/^\/api\/threads\/([^/]+)\/export$/)
    if (exm && req.method === 'GET') {
      if (!isUser) return forbidden()
      const id = decodeURIComponent(exm[1])
      const t = state.threads[id]
      if (!t) return json({ error: 'not found' }, 404)
      const stamp = (ms: number) => new Date(ms).toLocaleString('ja-JP')
      const nameOf = (m: Msg) => {
        const mach = m.machine ?? ownerOf(t)
        if (m.author === 'user') return 'あなた'
        if (m.author === 'system') return 'システム'
        if (m.author === 'hook') return `${mach ?? ''} 自動通知`.trim()
        return mach ?? 'Claude'
      }
      const lines = [`# ${t.title}`, '', `- 作業フォルダ: ${t.path ?? '-'}`, `- PC: ${t.host ?? '-'}${ownerOf(t) ? ` (${ownerOf(t)})` : ''}`, `- 書き出し: ${stamp(Date.now())}`, '']
      for (const m of state.messages.filter(x => x.thread === id)) {
        lines.push('---', '', `### ${nameOf(m)} · ${stamp(m.ts)}`, '')
        if (m.text) lines.push(m.text, '')
        if (m.meta?.image || m.meta?.attach) lines.push(`（添付: ${m.meta.name ?? m.meta.image ?? m.meta.attach}）`, '')
      }
      const fname = `${t.title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')}-${ymd()}.md`
      return new Response(lines.join('\n'), { headers: {
        'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="${fname.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fname)}`,
      } })
    }

    // ここから下のスレッド操作 (アーカイブ・削除禁止・プライベート・削除) は画面からだけ
    if (/^\/api\/threads\/[^/]+\/(archive|keep|nobackup|private|delete)$/.test(p) && !isUser) return forbidden()

    // プライベート: 画面と、そのスレッドのマシンだけが読める
    m = p.match(/^\/api\/threads\/([^/]+)\/private$/)
    if (m && req.method === 'POST') {
      const t = state.threads[decodeURIComponent(m[1])]
      if (!t) return json({ error: 'not found' }, 404)
      t.private = body.private !== false
      save()
      return json(t)
    }

    m = p.match(/^\/api\/threads\/([^/]+)\/archive$/)
    if (m && req.method === 'POST') {
      const t = state.threads[decodeURIComponent(m[1])]
      if (!t) return json({ error: 'not found' }, 404)
      t.archived = body.archived !== false
      t.archivedAt = t.archived ? Date.now() : undefined
      save()
      return json(t)
    }

    // 削除禁止 (永久保存): 手動でも自動でも消さない
    m = p.match(/^\/api\/threads\/([^/]+)\/keep$/)
    if (m && req.method === 'POST') {
      const t = state.threads[decodeURIComponent(m[1])]
      if (!t) return json({ error: 'not found' }, 404)
      t.keep = body.keep !== false
      save()
      return json(t)
    }

    // 添付をバックアップしない: { noBackup: true/false }
    m = p.match(/^\/api\/threads\/([^/]+)\/nobackup$/)
    if (m && req.method === 'POST') {
      const t = state.threads[decodeURIComponent(m[1])]
      if (!t) return json({ error: 'not found' }, 404)
      t.noBackup = body.noBackup !== false
      save()
      return json(t)
    }

    m = p.match(/^\/api\/threads\/([^/]+)\/delete$/)
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1])
      if (state.threads[id]?.keep) return json({ error: 'protected' }, 409)
      return deleteThread(id) ? json({ deleted: id }) : json({ error: 'not found' }, 404)
    }

    // ── コマンド (「/名前」で呼び出す登録済みスクリプト) ──
    // 実行係 (runner.ts) が各 PC で動き、その PC の commands.json に書いたものだけを実行する。
    // 掲示板から送れるのはコマンド名だけ。実行係は2秒ごとにここへ来て、登録内容を知らせ、待ちのジョブを持っていく
    if (req.method === 'POST' && p === '/api/runners/poll') {
      if (w.role !== 'machine') return forbidden() // 実行係はマシンの token で動かす。名前もマシン名に固定
      const name = w.name
      const cmds: CommandInfo[] = (Array.isArray(body.commands) ? body.commands : []).slice(0, 100)
        .map((c: any) => ({ name: String(c.name ?? '').slice(0, 60), description: String(c.description ?? '').slice(0, 200) }))
        .filter((c: CommandInfo) => /^[A-Za-z0-9_-]+$/.test(c.name))
      runners[name] = { name, host: String(body.host ?? ''), commands: cmds, lastSeen: Date.now() }
      const mine = jobs.filter(j => j.runner === name && j.status === 'queued')
      for (const j of mine) { j.status = 'running'; j.started = Date.now() }
      return json({ jobs: mine.map(j => ({ id: j.id, command: j.command })) })
    }
    if (req.method === 'GET' && p === '/api/commands') return isUser ? json(commandsView()) : forbidden()
    if (req.method === 'POST' && p === '/api/commands/run') {
      if (!isUser) return forbidden() // コマンドは画面から送ったものだけ実行する
      const cmd = String(body.command ?? '').replace(/^\//, '')
      const hit = commandsView().filter(c => c.name === cmd && (!body.runner || c.runner === body.runner))
      if (!hit.length) return json({ error: `「/${cmd}」は登録されていません` }, 404)
      const c = hit.find(x => x.online) ?? hit[0]
      if (!c.online) return json({ error: `${c.runner} の実行係がつながっていません` }, 409)
      const thread = body.thread && state.threads[body.thread] ? body.thread : COMMAND_THREAD
      if (thread === COMMAND_THREAD) upsertThread(COMMAND_THREAD, { title: '⚡ コマンド' }) // 削除禁止にはしない (要らなければ 🗑 で消せる。また実行すれば作り直す)
      const j: Job = { id: crypto.randomUUID().slice(0, 8), command: c.name, runner: c.runner, thread, status: 'queued', created: Date.now() }
      jobs.push(j)
      if (jobs.length > 200) jobs.splice(0, jobs.length - 200)
      addMessage(thread, 'system', 'notice', `▶ /${c.name} を ${c.runner} で実行します`)
      return json(j)
    }
    m = p.match(/^\/api\/jobs\/([A-Za-z0-9-]+)$/)
    if (m && req.method === 'POST') {
      const j = jobs.find(x => x.id === m![1])
      if (!j || w.role !== 'machine' || j.runner !== w.name || (j.status !== 'running')) return json({ error: 'not found' }, 404)
      j.status = body.ok ? 'done' : 'failed'
      const out = String(body.output ?? '').trim().slice(-1500)
      const head = body.ok ? `✅ /${j.command} が終わりました（${j.runner}）` : `❌ /${j.command} が失敗しました（${j.runner}${body.exitCode != null ? '、終了コード ' + body.exitCode : ''}）`
      addMessage(j.thread, 'system', 'notice', head + (out ? '\n\n```\n' + out + '\n```' : ''))
      return json(j)
    }

    // TODO
    if (p === '/api/todos' && req.method === 'GET') return json(state.todos)
    if (p === '/api/todos' && req.method === 'POST') {
      if (!body.text) return json({ error: 'text required' }, 400)
      let parent: number | undefined
      if (body.parent != null && body.parent !== '') {
        const pt = state.todos.find(x => x.id === Number(body.parent))
        if (!pt) return json({ error: 'parent not found' }, 400)
        if (pt.parent != null) return json({ error: 'subtasks can only be one level deep' }, 400)
        parent = pt.id
        if (pt.done) { pt.done = false; pt.doneAt = undefined } // 完了済みの親に子を足したら、親も未完了に戻す
      }
      const t: Todo = { id: ++state.todoSeq, text: String(body.text).slice(0, 500), done: false, thread: body.thread, created: Date.now(), parent }
      state.todos.push(t)
      save()
      return json(t)
    }
    m = p.match(/^\/api\/todos\/(\d+)$/)
    if (m && req.method === 'POST') {
      const t = state.todos.find(x => x.id === Number(m![1]))
      if (!t) return json({ error: 'not found' }, 404)
      // 消すときは子タスクも一緒に消す
      if (body.delete) { state.todos = state.todos.filter(x => x !== t && x.parent !== t.id); save(); return json({ deleted: t.id }) }
      // 進捗メモを足す: { note }
      if (body.note != null) {
        const text = String(body.note).trim().slice(0, 2000)
        if (!text) return json({ error: 'note required' }, 400)
        ;(t.notes ??= []).push({ ts: Date.now(), text, by: w.role === 'machine' ? w.name : 'user' })
        save()
        return json(t)
      }
      t.done = body.done !== false
      t.doneAt = t.done ? Date.now() : undefined
      // cascade: 親を完了にするとき、残りの子タスクも一緒に完了にする
      if (t.done && body.cascade) for (const c of state.todos) if (c.parent === t.id && !c.done) { c.done = true; c.doneAt = t.doneAt }
      save()
      return json(t)
    }

    return json({ error: 'not found' }, 404)
  },
})

console.log(`claude-board: http://${HOST}:${PORT}/?token=<config.json の token>`)
log(`[start] 起動しました (pid ${process.pid}, ${HOST}:${PORT})`)

const PAGE = /* html */ `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(APP_NAME)}</title>
<style>
:root{--bg:#f6f6f4;--card:#fff;--line:#e2e1dc;--ink:#1f1f1d;--sub:#6b6a65;--acc:#c96442;--ok:#2f8f5b;--warn:#b7791f}
@media (prefers-color-scheme:dark){:root{--bg:#1c1c1a;--card:#262624;--line:#3a3935;--ink:#ecebe6;--sub:#a3a29c;--acc:#e07a55;--ok:#4fbf83;--warn:#e0a84a}}
*{box-sizing:border-box}html,body{height:100%;overflow:hidden}
body{margin:0;font:15px/1.6 system-ui,"Hiragino Sans","Yu Gothic UI",sans-serif;background:var(--bg);color:var(--ink);display:flex;flex-direction:column;position:fixed;top:0;left:0;right:0;height:100vh;height:100dvh;overscroll-behavior:none}
header{display:flex;gap:8px;align-items:center;padding:10px 14px;padding-top:max(10px,env(safe-area-inset-top));border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:2}
header h1{font-size:16px;margin:0;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:6px 10px;cursor:pointer}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}
.wrap{display:grid;grid-template-columns:280px 1fr;flex:1;min-height:0}
#list,#main{min-height:0}header{flex:none}
#list{border-right:1px solid var(--line);overflow:auto;background:var(--card)}
.th{padding:10px 14px;border-bottom:1px solid var(--line);cursor:pointer}.th.sel{background:color-mix(in srgb,var(--acc) 12%,transparent)}
.th .t{font-weight:600;display:flex;gap:6px;align-items:center}.th .s{font-size:12px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.th .p{font-size:11px;color:var(--sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.th.arch .t{color:var(--sub)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--line);flex:none}.dot.on{background:var(--ok)}
.badge{font-size:11px;background:var(--acc);color:#fff;border-radius:9px;padding:0 6px}
#main{display:flex;flex-direction:column;min-width:0}#msgs{flex:1;overflow:auto;padding:14px}
.m{max-width:760px;margin:0 0 10px;padding:8px 12px;border-radius:10px;background:var(--card);border:1px solid var(--line);white-space:pre-wrap;word-break:break-word}
.m.user{margin-left:auto;background:color-mix(in srgb,var(--acc) 14%,var(--card))}
.m.status,.m.notice,.m.relay{font-size:13px;color:var(--sub)}.m.dm{border-left:3px solid var(--acc)}.m.permission{border-color:var(--warn)}
.m .h{font-size:11px;color:var(--sub);margin-bottom:2px;display:flex;align-items:center;gap:6px}
.cp{margin-left:auto;border:none;background:none;padding:0 2px;font-size:13px;opacity:.6;cursor:pointer}.cp:hover{opacity:1}
.m.long:not(.open) .body{max-height:13em;overflow:hidden;-webkit-mask-image:linear-gradient(#000 65%,transparent);mask-image:linear-gradient(#000 65%,transparent)}
.more{margin-top:4px;font-size:13px;padding:2px 10px}
.md{white-space:normal}.md p{margin:0 0 .6em}.md p:last-child{margin-bottom:0}.md ul,.md ol{margin:.2em 0 .6em;padding-left:1.4em}
.md .mh{font-weight:700;margin:.5em 0 .2em}.md a{color:var(--acc)}
.md code{font:13px ui-monospace,Consolas,monospace;background:color-mix(in srgb,var(--ink) 8%,transparent);padding:0 4px;border-radius:4px}
.md pre{background:color-mix(in srgb,var(--ink) 8%,transparent);padding:8px 10px;border-radius:6px;overflow:auto;white-space:pre;margin:.3em 0 .6em}.md pre code{background:none;padding:0}
.file{display:inline-flex;gap:6px;align-items:center;margin-top:4px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);text-decoration:none;max-width:100%}
.file span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.file small{color:var(--sub);flex:none}
.img{display:block;max-width:100%;max-height:320px;border-radius:8px;margin-top:4px}
.att{display:flex;align-items:center;padding:0 10px;border:1px solid var(--line);border-radius:8px;cursor:pointer;font-size:20px}.m .acts{margin-top:6px;display:flex;gap:6px}
form{display:flex;gap:8px;padding:10px;border-top:1px solid var(--line);background:var(--card)}
textarea{flex:1;font:inherit;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);resize:vertical;min-height:42px}
.todo{display:flex;gap:8px;align-items:flex-start;padding:8px 0;border-bottom:1px solid var(--line)}.todo.done span{text-decoration:line-through;color:var(--sub)}
.todo span{flex:1}.todo small{color:var(--sub)}.todo.sub{padding-left:34px}.todo .tg{padding:0 6px;border:0;background:none;color:var(--sub)}.todo .prog{font-size:12px;color:var(--acc)}.tnotes{margin:0 0 6px 34px;padding:6px 10px;border-left:3px solid var(--line);font-size:14px}.tnotes.sub{margin-left:68px}.tn{margin-bottom:6px;white-space:pre-wrap}.tn small{color:var(--sub)}.tadd{border:0;background:none;padding:2px 4px;font-size:13px;color:var(--acc);cursor:pointer}.tadd:hover{text-decoration:underline}.todo.tl{padding:2px 0 6px 34px;border-bottom:1px solid var(--line)}.tnotes .tadd{margin-left:-4px}
.empty{color:var(--sub);padding:30px;text-align:center}
#cmds{border-top:1px solid var(--line);background:var(--card);max-height:40vh;overflow:auto}
#cmds .c{padding:8px 14px;border-bottom:1px solid var(--line);cursor:pointer}#cmds .c b{font-family:ui-monospace,Consolas,monospace}
#cmds .c small{display:block;color:var(--sub)}#cmds .c.off{opacity:.45}
.row{display:flex;gap:8px;align-items:flex-start;max-width:800px;margin:0 0 10px}.row.user{flex-direction:row-reverse;margin-left:auto}
.row .m{margin:0;flex:1;min-width:0}.row.user .m{margin-left:0}
.av{width:46px;height:46px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;color:#fff;overflow:hidden;user-select:none;line-height:1}
.av img{width:100%;height:100%;object-fit:cover;display:block}.av.sm{width:28px;height:28px;font-size:11px}.av.lg{width:72px;height:72px;font-size:24px}
.row .av.sm{margin:4px 9px 0}
.avw{position:relative;flex:none;display:inline-flex}.avw .dot{position:absolute;right:-2px;bottom:-2px;border:2px solid var(--card);width:10px;height:10px}.avw.off .av{opacity:.55}
.ic{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--line)}.ic b{flex:1}
.ic label{border:1px solid var(--line);border-radius:8px;padding:6px 10px;cursor:pointer;background:var(--card)}form[hidden]{display:none}
.cp.on{opacity:1}.cp+.cp{margin-left:0}.row.hl .m{outline:2px solid var(--acc);outline-offset:2px;transition:outline-color 1s}
.an{padding:10px 12px;margin:0 0 10px;border:1px solid var(--line);border-radius:10px;background:var(--card);cursor:pointer;max-width:760px}
.an .at{font-weight:700;display:flex;gap:6px;align-items:center}.an .at span{flex:1;min-width:0}.an .ah{font-size:12px;color:var(--sub)}
.an .ax{font-size:13px;color:var(--sub);white-space:pre-wrap;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;margin-top:4px}
.an button{padding:2px 8px;font-size:13px}.an.old{border-color:var(--warn);border-width:2px}
.bch{position:sticky;top:-14px;margin:-14px -14px 12px;padding:10px 14px;background:var(--bg);border-bottom:1px solid var(--line);z-index:1}
.bcg{display:flex;flex-wrap:wrap;gap:6px}.bcg button{border-radius:999px;padding:4px 12px}.bcg small{opacity:.7}
.bct{font-size:12px;color:var(--sub);margin-top:6px}.bct .off{opacity:.6}
.bc{max-width:760px;margin:0 0 12px auto;padding:8px 12px;border-radius:10px;border:1px solid var(--line);background:color-mix(in srgb,var(--acc) 10%,var(--card))}
.bc .body{white-space:pre-wrap;word-break:break-word;margin-bottom:6px}
.bcr{font-size:13px;padding:5px 0;border-top:1px dashed var(--line);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bcr.off{cursor:default;opacity:.6}.bcr small{color:var(--sub)}
.bce label{display:block}.bce #bcname{font:inherit;padding:6px 8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);width:min(320px,70%)}
.bce h4{margin:14px 0 4px;font-size:13px;color:var(--sub)}.bce .ck{display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--line)}.bce .acts{margin-top:14px;display:flex;gap:8px}
.lib{display:grid;grid-template-columns:repeat(auto-fill,minmax(56px,1fr));gap:8px;padding:10px 0 12px;border-bottom:1px solid var(--line)}
.lib img{width:100%;aspect-ratio:1;border-radius:50%;cursor:pointer;image-rendering:pixelated;border:2px solid transparent}.lib img:hover{border-color:var(--acc)}
.lib .my{position:relative;display:block}.lib .my img{image-rendering:auto}.lib .my button{position:absolute;top:-4px;right:-4px;padding:0 4px;font-size:10px;line-height:1.4;border-radius:50%}
.lib .libadd{display:flex;flex-direction:column;align-items:center;justify-content:center;aspect-ratio:1;border:2px dashed var(--line);border-radius:50%;cursor:pointer;font-size:18px;line-height:1.1;color:var(--sub);text-align:center}.lib .libadd small{font-size:9px}.lib .libadd:hover{border-color:var(--acc)}
#qt{display:flex;gap:8px;align-items:flex-start;padding:6px 12px;background:var(--card);border-top:1px solid var(--line);font-size:13px;color:var(--sub)}#qt[hidden]{display:none}#qt span{flex:1;min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:pre-wrap;border-left:3px solid var(--acc);padding-left:8px}#qt button{padding:0 8px}
.qb{font-size:13px;color:var(--sub);border-left:3px solid var(--acc);padding:2px 8px;margin:2px 0 6px;cursor:pointer;white-space:pre-wrap;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical}.qb b{color:var(--ink);font-weight:600}
#pend{display:flex;gap:8px;padding:8px 12px 0;overflow-x:auto;background:var(--card);border-top:1px solid var(--line)}#pend[hidden]{display:none}#pend .pf img{cursor:zoom-in}#pv{position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;cursor:zoom-out}#pv[hidden]{display:none}#pv img{max-width:96vw;max-height:94vh;object-fit:contain;border-radius:4px;background:#fff}#pend .pf{position:relative;flex:none;width:72px;height:72px;border:1px solid var(--line);border-radius:8px;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:11px;color:var(--sub);text-align:center;word-break:break-all;padding:2px}#pend .pf img{width:100%;height:100%;object-fit:cover}#pend .pf button{position:absolute;top:2px;right:2px;width:22px;height:22px;padding:0;border-radius:50%;line-height:20px;font-size:12px;background:rgba(0,0,0,.6);color:#fff;border:0}
#qk{display:flex;gap:6px;padding:8px 10px 0;overflow-x:auto;background:var(--card);border-top:1px solid var(--line);scrollbar-width:none}#qk[hidden]{display:none}
#qk button{flex:none;border-radius:999px;padding:5px 12px;font-size:14px;white-space:nowrap}#qk+form{border-top:none}
#hm{display:contents}#more{display:none}header{position:relative}#ttsv,#ttss{font-size:12px;max-width:200px;padding:4px}
@media (max-width:720px){#more{display:inline-block;font-weight:700}#hm{display:none}header.menu #hm{display:flex;flex-direction:column;gap:4px;position:absolute;right:8px;top:100%;margin-top:4px;padding:6px;background:var(--card);border:1px solid var(--line);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.18);z-index:5;min-width:190px}
header.menu #hm button{text-align:left;padding:8px 10px}header.menu #hm button::after{content:attr(data-lb);margin-left:10px}
body:has(.wrap.open) #priv,body:has(.wrap:not(.open)) #icons,body:has(.wrap:not(.open)) #yomi,body:has(.wrap:not(.open)) #archl,body:has(.wrap.open) #exp,body:has(.wrap.open) #arch,body:has(.wrap.open) #keep,body:has(.wrap.open) #nobk,body:has(.wrap.open) #ttst,body:has(.wrap.open) #profsel,body:has(.wrap.open) #del{display:none}
header button{padding:6px 8px}.wrap{grid-template-columns:1fr}.wrap.open #main{display:none}.wrap:not(.open) #list{display:none}}
</style></head><body>
<header><button id="back" title="一覧">☰</button><h1 id="title">${esc(APP_NAME)}</h1>
<button id="more" title="メニュー">⋯</button><div id="hm"><button id="archl" data-lb="アーカイブも表示" title="アーカイブしたスレッドも一覧に出す">🗃</button><button id="pres" data-lb="プレゼンモード" title="プレゼンモード（アイコンを標準に戻し、PC 名・作業フォルダ・パスを隠す。この端末だけ）">🎭</button><button id="icons" data-lb="アイコン設定" title="ユーザーアイコンの設定">⚙</button><button id="yomi" data-lb="読み上げの設定" title="読み上げの設定（カッコの扱い・読み方の置き換え）">📖</button><button id="tts" data-lb="この端末で音を出す" title="この端末で音を出す（オンのあいだ、🗣 にしたセッションの返事を、この端末で読み上げる）">🔈</button><select id="ttsv" hidden title="読み上げの声（VOICEVOX）"></select><select id="ttss" hidden title="読み上げの速さ"><option value="0.8">速さ 0.8</option><option value="0.9">速さ 0.9</option><option value="1">速さ 1.0</option><option value="1.1">速さ 1.1</option><option value="1.2">速さ 1.2</option><option value="1.3">速さ 1.3</option><option value="1.4">速さ 1.4</option><option value="1.5">速さ 1.5</option><option value="1.6">速さ 1.6</option><option value="1.7">速さ 1.7</option><option value="1.8">速さ 1.8</option><option value="1.9">速さ 1.9</option><option value="2">速さ 2.0</option></select>
<button id="exp" data-lb="書き出し" hidden title="このスレッドを書き出す（Markdown でダウンロード）">💾</button><button id="arch" data-lb="アーカイブ" hidden>📦</button><button id="priv" data-lb="プライベート" hidden title="プライベートの切り替え（画面と、このスレッドの PC だけが読める）">👁</button><button id="keep" data-lb="削除禁止" hidden title="削除禁止（永久保存）の切り替え">🔓</button><button id="nobk" data-lb="添付のバックアップ" hidden title="添付のバックアップの切り替え">🗄</button><button id="redit" data-lb="部屋の参加者" hidden title="部屋の参加者を変える">👥</button><button id="ttst" data-lb="このスレッドを読み上げる" hidden>🤐</button><select id="profsel" hidden></select><button id="del" data-lb="削除" hidden title="このスレッドを削除">🗑</button></div></header>
<div class="wrap" id="wrap"><div id="list"></div><div id="main"><div id="msgs"></div>
<div id="cmds" hidden></div><div id="qt" hidden></div><div id="qk" hidden></div><div id="pend" hidden></div><div id="pv" hidden title="クリックか Esc で閉じる"><img alt=""></div><form id="f"><label class="att" id="attl" title="画像・ファイルを添付">📎<input type="file" id="file" multiple hidden></label><textarea id="txt" placeholder="このスレッドのセッションに送る (Ctrl+Enter)"></textarea><button class="pri">送信</button></form></div></div>
<script>
if(location.search)history.replaceState(null,'','/');
let cmds=[],showArch=!!localStorage.getItem('showArch'),seq=0,threads=[],todos=[],msgs={},exp=new Set(),mainKey='',stick=true,sel=localStorage.getItem('sel')||'__todo',seen=JSON.parse(localStorage.getItem('seen')||'{}');
if(window.visualViewport){const vv=window.visualViewport,fit=()=>{const b=document.getElementById('msgs'),s=stick,top=b?b.scrollTop:0;document.body.style.height=vv.height+'px';document.body.style.top=vv.offsetTop+'px';if(b){if(s)b.scrollTop=b.scrollHeight;else b.scrollTop=top}};vv.addEventListener('resize',fit);vv.addEventListener('scroll',fit);fit()}
const $=s=>document.querySelector(s),esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=t=>new Date(t).toLocaleString('ja-JP',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
const who={user:'あなた',claude:'Claude',hook:'自動通知',system:'システム'};
// ユーザーアイコン: 画像があればそれ、なければマシン名の頭文字を色付きの丸で出す。キーはマシン名、あなたは __user、システムは __system
let tOpen=new Set(JSON.parse(localStorage.getItem('tOpen')||'[]')),tNote=new Set();
let avatars={},presAv={},waits=[],machines=[],anchors=[],quick=[],avatarLib=[],libFor='';
// 一斉送信: groups は画面で作ったグループ、mgroups はマシンのグループ (home / office)、bcEdit は編集中のグループ
let groups=[],mgroups={},broadcasts=[],bcGroup=localStorage.getItem('bcGroup')||'__all',bcEdit=null;
const bcCands=()=>threads.filter(t=>t.owner&&machines.includes(t.owner)&&!t.archived&&!t.shared);
function bcGroups(){const gs=[...new Set(Object.values(mgroups))].sort((a,b)=>(a==='home'?0:1)-(b==='home'?0:1)||a.localeCompare(b));return [{id:'__all',name:'全部'}].concat(gs.map(g=>({id:'__g:'+g,name:g==='home'?'自宅':g==='office'?'会社':g})),groups)}
function bcTargets(g){const c=bcCands();if(g==='__all')return c;if(g.startsWith('__g:'))return c.filter(t=>mgroups[t.owner]===g.slice(4));
 const grp=groups.find(x=>x.id===g);return grp?c.filter(t=>grp.members.includes('m:'+t.owner)||grp.members.includes('t:'+t.id)):[]}
// 一斉送信した先の返事: その書き込みより後の、最初の Claude の書き込み
function bcReply(s){return (msgs[s.thread]||[]).find(m=>m.seq>s.seq&&m.author==='claude'&&m.kind!=='status')}
// アンカーの仮のタイトル: 見出し → 太字 → 最初の行。記号を外して 40 文字まで (付けるときに直せる)
function autoTitle(m){const s=m.text||'',h=s.match(/^#{1,4}\\s+(.+)$/m)||s.match(/\\*\\*([^*\\n]{4,})\\*\\*/);
 let t=h?h[1]:(s.split('\\n').find(l=>l.trim()&&!/^\\x60\\x60\\x60/.test(l.trim()))||'');
 t=plain(t).replace(/^[\\s\\-*・>#📨📤]+/,'').trim();if(!t)t=(m.meta&&m.meta.name)||'アンカー';return t.slice(0,40)}
const AVC=['#c96442','#2f8f5b','#3b6fb6','#8e5bb5','#b7791f','#2a9d9d','#c0487a','#5b7f2f'];
function avColor(k){let h=0;for(const c of k)h=(h*31+c.charCodeAt(0))>>>0;return AVC[h%AVC.length]}
// プレゼンモード (この端末だけ。localStorage に覚える): ほかの人に画面を見せるとき用。
// 設定したアイコンは使わず頭文字の丸に戻し、マシン名は PC-A, PC-B… に置き換え、PC 名・作業フォルダ・パスを隠す
let pres=!!localStorage.getItem('pres');
const nm=k=>{if(!pres||!k||k.startsWith('__'))return k;const i=machines.indexOf(k);return 'PC-'+(i<0?'?':i<26?String.fromCharCode(65+i):String(i+1))};
const PATHRE=/(?:\\b[A-Za-z]:[\\\\/]|\\\\\\\\[\\w.-]+\\\\|\\/(?:home|Users|mnt|c|d|e)\\/)[\\w.\\\\/~+:@%#=$-]*/g;
// 本文の中の PC 名とパスを隠す (PC 名はスレッドの情報から集める)
function pm(s){s=String(s??'');if(!pres)return s;s=s.replace(PATHRE,'‹パス›');
 const hs=[...new Set(threads.map(t=>t.host).filter(h=>h&&h.length>=3))].sort((a,b)=>b.length-a.length);
 for(const h of hs){const t=threads.find(x=>x.host===h);s=s.replace(new RegExp(h.replace(/[.*+?^\${}()|[\\]\\\\]/g,'\\\\$&'),'gi'),t&&t.owner?nm(t.owner):'PC')}
 return s}
// スレッドごとのアイコン: キーは 't:スレッドID'。設定があればマシンのアイコンより優先する
const tk=(id,fb)=>{const k='t:'+id;return (pres?presAv[k]:avatars[k])?k:fb};
const lbl=k=>k==='__user'?'あなた':k.startsWith('t:')?((threads.find(x=>x.id===k.slice(2))||{}).title||k.slice(2)):nm(k);
let tAdd=new Set();
function av(k,cls){const f=pres?'':avatars[k];cls='av'+(cls?' '+cls:'');
 if(pres&&presAv[k])return '<span class="'+cls+'"><img src="/avatar-lib/'+esc(presAv[k])+'" alt=""'+(presAv[k].startsWith('my-')?'':' style="image-rendering:pixelated"')+'></span>';
 if(f)return '<span class="'+cls+'"><img src="/avatars/'+esc(f)+'" alt=""></span>';
 if(k==='__system')return '<span class="'+cls+'" style="background:#8a8984">⚙</span>';
 if(k==='__room')return '<span class="'+cls+'" style="background:#3b6fb6">💬</span>';
 const n=nm(k);return '<span class="'+cls+'" style="background:'+avColor(n)+'">'+esc(k==='__user'?'👤':pres?n.slice(3,5):k.slice(0,2))+'</span>'}
// 投稿のアイコンのキー: 投稿したマシン (無ければスレッドの持ち主のマシン)
function avKey(m){if(m.author==='user')return '__user';if(m.author==='system')return '__system';const t=threads.find(x=>x.id===m.thread);return m.machine||(t&&t.owner)||'__system'}
function avName(m,k){if(m.meta&&m.meta.room_from)return nm(k)+(m.meta.room_from_title?' · '+m.meta.room_from_title:'');if(m.author==='user'||m.author==='system'||k==='__system')return who[m.author];return m.author==='hook'?nm(k)+' · 自動通知':nm(k)}
async function api(p,o={}){const r=await fetch(p,{...o,headers:{'content-type':'application/json'}});if(!r.ok)throw new Error(r.status);return r.json()}
// 定期取得と送信後の取得が重なると同じ書き込みを2回足してしまうので、取得は1本ずつにし、seq で重複も除く
let pq=Promise.resolve(),busy=0;function poll(){busy++;return pq=pq.then(poll1).finally(()=>busy--)}
async function poll1(){try{const s=await api('/api/state?after='+seq);if(s.seq<seq)return;seq=s.seq;threads=s.threads;todos=s.todos;cmds=s.commands||[];avatars=s.avatars||{};presAv=s.presAvatars||{};machines=s.machines||[];anchors=s.anchors||[];quick=s.quick||[];avatarLib=s.avatarLib||[];groups=s.groups||[];mgroups=s.mgroups||{};broadcasts=s.broadcasts||[];waits=s.waits||[];if(s.ttsCfg)ttsCfg=s.ttsCfg;if(s.profiles)profiles=s.profiles;showCmds();
 // 消されたスレッドの書き込みは手元からも消す (同じ ID で作り直されたときは、作り直す前の分を落とす)
 const live={};for(const t of threads)live[t.id]=t.created;
 for(const id in msgs){if(!(id in live))delete msgs[id];else msgs[id]=msgs[id].filter(m=>m.ts>=live[id])}
 for(const m of s.messages){const a=(msgs[m.thread]=msgs[m.thread]||[]);if(!a.length||a[a.length-1].seq<m.seq)a.push(m)}render(s.messages.some(m=>m.thread===sel));
 if(ttsFrom===Infinity)ttsFrom=seq;else ttsFeed(s.messages)}catch(e){}}
// 小さな Markdown 表示 (コードブロック・インラインコード・太字・見出し・箇条書き・リンク)。必ず esc してから変換する。
// http(s) 以外のリンク (#terminal/… やファイル名など Claude アプリ内でしか意味のないもの) はリンクにせず文字だけ残す
function md(s){const B=[],ph=h=>{B.push(h);return '\\u0000'+(B.length-1)+'\\u0000'};s=esc(s);
 s=s.replace(/\\x60\\x60\\x60[^\\n]*\\n([\\s\\S]*?)\\x60\\x60\\x60/g,(_,c)=>ph('<pre><code>'+c.replace(/\\n$/,'')+'</code></pre>'));
 const inl=t=>t.replace(/\\x60([^\\x60\\n]+)\\x60/g,(_,c)=>ph('<code>'+c+'</code>')).replace(/\\*\\*([^*\\n]+)\\*\\*/g,'<b>$1</b>')
  .replace(/\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)/g,(_,x,u)=>/^https?:\\/\\//.test(u)?'<a href="'+u+'" target="_blank" rel="noopener">'+x+'</a>':x);
 const out=[];let list=null,para=[];
 const endPara=()=>{if(para.length){out.push('<p>'+para.join('<br>')+'</p>');para=[]}},endList=()=>{if(list){out.push('</'+list+'>');list=null}};
 for(const line of s.split('\\n')){let m;
  if(/^\\u0000\\d+\\u0000$/.test(line.trim())){endPara();endList();out.push(line.trim());continue}
  if(!line.trim()){endPara();endList();continue}
  if(m=line.match(/^#{1,4}\\s+(.*)/)){endPara();endList();out.push('<div class="mh">'+inl(m[1])+'</div>');continue}
  if(m=line.match(/^\\s*(?:[-*]|(\\d+)\\.)\\s+(.*)/)){const t=m[1]?'ol':'ul';endPara();
   if(list!==t){endList();out.push(t==='ol'?'<ol start="'+m[1]+'">':'<ul>');list=t}out.push('<li>'+inl(m[2])+'</li>');continue}
  endList();para.push(inl(line))}
 endPara();endList();
 return out.join('').replace(/\\u0000(\\d+)\\u0000/g,(_,i)=>B[i])}
const size=b=>{b=Number(b);return !b?'':b<1024?b+' B':b<1048576?(b/1024).toFixed(0)+' KB':(b/1048576).toFixed(1)+' MB'};
const plain=s=>s.replace(/\\*\\*|\\x60/g,'').replace(/\\[([^\\]]+)\\]\\([^)]+\\)/g,'$1');
function unread(id){return (msgs[id]||[]).filter(m=>m.seq>(seen[id]||0)&&m.author!=='user').length}
function render(scroll){
 $('#pres').classList.toggle('pri',pres);document.body.classList.toggle('pres',pres);const nArch=threads.filter(t=>t.archived).length;$('#archl').textContent='🗃'+(nArch?' '+nArch:'');$('#archl').classList.toggle('pri',showArch);
 $('#archl').title=showArch?'アーカイブしたスレッドを隠す':'アーカイブしたスレッドも一覧に出す';
 const show=showArch,list=threads.filter(t=>show||!t.archived).sort((a,b)=>b.updated-a.updated);
 const open=todos.filter(t=>!t.done).length;
 $('#list').innerHTML='<div class="th '+(sel==='__wait'?'sel':'')+'" data-id="__wait"><div class="t">🙋 待ち '+(waits.length?'<span class="badge">'+waits.length+'</span>':'')+'</div><div class="s">'+(waits.length?'承認やお返事を待っています':'待っているものはありません')+'</div></div>'+
 '<div class="th '+(sel==='__todo'?'sel':'')+'" data-id="__todo"><div class="t">📝 自分のタスク '+(open?'<span class="badge">'+open+'</span>':'')+'</div><div class="s">全セッション共通のTODO</div></div>'+
 '<div class="th '+(sel==='__anchors'?'sel':'')+'" data-id="__anchors"><div class="t">🔖 アンカー '+(anchors.length?'<small>'+anchors.length+'</small>':'')+'</div><div class="s">目印を付けた投稿へ飛べます</div></div>'+
 '<div class="th '+(sel==='__bc'?'sel':'')+'" data-id="__bc"><div class="t">📣 一斉送信</div><div class="s">グループのセッションにまとめて送る</div></div>'+
 '<div class="th '+(sel==='__roomedit'&&!roomEdit.id?'sel':'')+'" data-id="__roomnew"><div class="t">💬 部屋を作る</div><div class="s">選んだセッションだけのチャット部屋（自宅と会社もまたげる）</div></div>'+
 list.map(t=>{const last=(msgs[t.id]||[]).slice(-1)[0],u=t.id===sel?0:unread(t.id);
  return '<div class="th '+(t.id===sel?'sel':'')+(t.archived?' arch':'')+'" data-id="'+esc(t.id)+'"><div class="t"><span class="avw'+(t.online?'':' off')+'">'+av(t.room?tk(t.id,'__room'):tk(t.id,t.owner||'__system'),'sm')+(t.online?'<span class="dot on"></span>':'')+'</span>'+esc(t.title)+(t.archived?' <small>📦</small>':'')+(t.alert?' <small title="'+({login:'ログインが必要',limit:'使用量の上限',billing:'支払い・アカウント',error:'エラーで停止'}[t.alert]||'停止')+'">'+({login:'🔑',limit:'⏳',billing:'💳'}[t.alert]||'⚠')+'</small>':'')+(t.speak?' <small title="このセッションは読み上げる">🔊</small>':'')+(t.keep?' <small>🔒</small>':'')+(t.private?' <small>🕶</small>':'')+(u?' <span class="badge">'+u+'</span>':'')+'</div>'+(t.path&&!pres?'<div class="p">'+esc(t.path.split('/').slice(-3).join('/'))+'</div>':'')+'<div class="s">'+esc(t.host&&!pres?t.host+' · ':'')+esc(last?(plain(pm(last.text))||(last.meta&&last.meta.attach?'📄 '+(last.meta.name||'ファイル'):'📷 画像')).slice(0,60):'')+'</div></div>'}).join('');
 $('#icons').classList.toggle('pri',sel==='__icons');$('#yomi').classList.toggle('pri',sel==='__yomi');const tr=threads.find(x=>x.id===sel&&x.room);
 $('#f').hidden=sel==='__wait'||sel==='__icons'||sel==='__yomi'||sel==='__anchors'||sel==='__roomedit'||(sel==='__bc'&&!!bcEdit);$('#attl').style.display=sel==='__bc'||tr?'none':'';
 // 定型文ボタン: スレッドを開いているときだけ出す
 const qh=quick.map((q,i)=>'<button data-q="'+i+'">'+esc(q)+'</button>').join('')+'<button data-qedit="1" title="定型文を編集">✏</button>';
 $('#qk').hidden=sel.startsWith('__')||!threads.some(x=>x.id===sel);if($('#qk').dataset.h!==qh){$('#qk').innerHTML=qh;$('#qk').dataset.h=qh}
 const t=threads.find(x=>x.id===sel);$('#title').textContent=sel==='__wait'?'待ち':sel==='__todo'?'自分のタスク':sel==='__icons'?'ユーザーアイコン':sel==='__yomi'?'読み上げの設定':sel==='__anchors'?'アンカー':sel==='__bc'?'一斉送信':sel==='__roomedit'?(roomEdit.id?'部屋の参加者':'部屋を作る'):t?t.title+(t.online?'（接続中）':''):'${esc(APP_NAME)}';
 $('#exp').hidden=$('#arch').hidden=$('#priv').hidden=$('#keep').hidden=$('#nobk').hidden=$('#ttst').hidden=$('#del').hidden=!t;if(t){const on=!!t.speak;$('#ttst').textContent=on?'🗣':'🤐';$('#ttst').classList.toggle('pri',on);$('#ttst').title=on?'このセッションの返事を読み上げます（どの端末でも共通。音が出るのは 🔊 の端末だけ。押すとやめる）':'このセッションの返事を読み上げる（どの端末でも共通）';$('#nobk').textContent=t.noBackup?'🚫':'🗄';$('#nobk').title=t.noBackup?'添付をバックアップしていません（押すとバックアップする）':'添付をバックアップしています（押すとしない）';$('#nobk').classList.toggle('pri',!!t.noBackup);$('#priv').textContent=t.private?'🕶':'👁';$('#priv').classList.toggle('pri',!!t.private);$('#arch').textContent=t.archived?'📤':'📦';$('#arch').title=t.archived?'アーカイブから戻す':'アーカイブ';$('#keep').textContent=t.keep?'🔒':'🔓';$('#keep').classList.toggle('pri',!!t.keep);$('#del').disabled=!!t.keep;$('#del').style.opacity=t.keep?.35:1}profSel(t);
 $('#redit').hidden=!tr;if(tr)$('#priv').hidden=true;
 $('#txt').placeholder=sel==='__todo'?'タスクを追加 (Ctrl+Enter)':sel==='__bc'?'選んだグループの接続中のセッションに送る (Ctrl+Enter)':tr?'部屋の参加者全員に送る (Ctrl+Enter)':'このスレッドのセッションに送る (Ctrl+Enter)';
 // 表示内容が変わっていなければ投稿欄は描き直さない (画像の再読み込みで画面が動くのを防ぐ)
 const ml=msgs[sel]||[],key=(pres?'P|'+JSON.stringify(presAv)+'|':'')+sel+'|'+JSON.stringify(avatars)+'|'+(sel==='__yomi'?JSON.stringify(ttsCfg):sel==='__todo'?JSON.stringify(todos)+JSON.stringify(threads.map(x=>x.title))+[...tOpen].join(',')+'|'+[...tNote].join(','):sel==='__icons'?[...tAdd].join(',')+'|'+machines.join(',')+'|'+libFor+'|'+avatarLib.join(','):sel==='__wait'?JSON.stringify(waits)+'|'+Math.floor(Date.now()/60000)+'|'+threads.map(x=>x.title).join(','):sel==='__anchors'?JSON.stringify(anchors):sel==='__bc'?(bcEdit?'edit':seq)+'|'+bcGroup+'|'+JSON.stringify(groups)+broadcasts.length+threads.map(x=>x.id+x.online).join(','):sel==='__roomedit'?JSON.stringify(roomEdit):(tr?JSON.stringify(tr.room)+roomMem(tr).map(x=>x.id+x.online).join(','):'')+(ml.length?ml[ml.length-1].seq:0)+'|'+ml.length+'|'+[...exp].join(',')+'|'+anchors.filter(a=>a.thread===sel).map(a=>a.seq).join(',')+'|'+waits.filter(w=>w.thread===sel).map(w=>w.seq).join(','));
 if(key===mainKey){if(scroll&&sel!=='__icons'&&sel!=='__anchors')stickBottom();return}
 mainKey=key;
 if(sel==='__bc'){renderBc(scroll);return}
 if(sel==='__roomedit'){renderRoomEdit();return}
 if(sel==='__wait'){const now=Date.now();$('#msgs').innerHTML=(waits.length?'<div class="empty" style="padding:6px 0 10px;text-align:left">古い順です。押すとその投稿へ飛びます。返事をすると自動で消えます（✓ で手動でも消せます）。📌 は投稿の 🙋 で手で入れたもの（✓ で消すまで残ります）、❓ はセッションの最後の投稿が質問で終わっていて 10 分返事が無いものです。10分以上たったものは ⏰ が付きます。</div>':'<div class="empty">待っているものはありません 🎉</div>')+
  waits.slice().sort((a,b)=>a.seq-b.seq).map(w=>{const th=threads.find(x=>x.id===w.thread),mi=Math.floor((now-w.ts)/60000),old=mi>=10;
   return '<div class="an'+(old?' old':'')+'" data-wjump="'+w.seq+'"><div class="at"><span>'+(w.kind==='alert'?'🚨 止まっています':w.kind==='perm'?'🔐 承認':w.kind==='pin'?'📌 手で追加':w.kind==='auto'?'❓ 質問かも':'🙋 お願い')+' · '+esc(th?th.title:w.thread)+'</span><button data-wdone="'+w.seq+'" title="待ちから消す">✓</button></div>'+
    '<div class="ah">'+fmt(w.ts)+(old?' · ⏰ '+(mi>=60?Math.floor(mi/60)+'時間':mi+'分')+'待ち':'')+'</div><div class="ax">'+esc(plain(pm(w.text)))+'</div></div>'}).join('');
  if(scroll)$('#msgs').scrollTop=0;return}
 if(sel==='__anchors'){$('#msgs').innerHTML=(anchors.length?'':'<div class="empty">アンカーはまだありません。投稿の 🔖 を押すと付けられます</div>')+
  anchors.slice().sort((a,b)=>b.created-a.created).map(a=>{const th=threads.find(x=>x.id===a.thread);
   return '<div class="an" data-jump="'+a.id+'"><div class="at"><span>🔖 '+esc(a.title)+'</span><button data-anren="'+a.id+'" title="名前を変える">✏</button><button data-andel="'+a.id+'" title="アンカーを消す">🗑</button></div>'+
    '<div class="ah">'+esc(th?th.title:a.threadTitle)+' · '+fmt(a.ts)+(th?'':'（スレッドは消えています）')+'</div><div class="ax">'+esc(plain(pm(a.excerpt)))+'</div></div>'}).join('');
  if(scroll)$('#msgs').scrollTop=0;return}
 if(sel==='__yomi'){renderYomi(scroll);return}
 if(sel==='__icons'){$('#msgs').innerHTML='<div class="empty" style="padding:6px 0 10px;text-align:left">'+(pres?'🎭 プレゼンモード中です。ここで選ぶのは、プレゼンモードのときに出すアイコンです（標準アイコンから選べます。選ばなければ頭文字の丸）。':'投稿の横に出るアイコンです。画像は正方形に切り抜いて小さくしてから保存します。')+'</div>'+
  icRows(['__user'].concat(machines))+'<h4 style="margin:18px 0 4px;color:var(--sub);font-size:13px">スレッドごとのアイコン（設定するとマシンのアイコンより優先）</h4>'+icRows(tkeys())+
  '<div class="ic"><select id="tadd" style="font:inherit;padding:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);max-width:100%"><option value="">＋ スレッドを選んで追加…</option>'+threads.filter(t=>!t.archived&&!tkeys().includes('t:'+t.id)).sort((a,b)=>a.title.localeCompare(b.title)).map(t=>'<option value="'+esc(t.id)+'">'+esc(t.title)+'</option>').join('')+'</select></div>';if(scroll)$('#msgs').scrollTop=0;return}
 function icRows(keys){return keys.map(k=>'<div class="ic">'+av(k.startsWith('t:')?tk(k.slice(2),(threads.find(x=>x.id===k.slice(2))||{}).room?'__room':(threads.find(x=>x.id===k.slice(2))||{}).owner||'__system'):k,'lg')+'<b>'+esc(lbl(k))+'</b>'+(true?'<button data-libfor="'+esc(k)+'"'+(libFor===k?' class="pri"':'')+'>標準から選ぶ</button>':'')+(pres?(presAv[k]?'<button data-presdel="'+esc(k)+'">頭文字に戻す</button>':''):'<label>画像を選ぶ<input type="file" accept="image/*" data-av="'+esc(k)+'" hidden></label>'+(avatars[k]?'<button data-avdel="'+esc(k)+'">元に戻す</button>':''))+'</div>'+
   (libFor===k?'<div class="lib">'+avatarLib.filter(f=>f.startsWith('my-')).map(f=>'<span class="my"><img src="/avatar-lib/'+esc(f)+'" data-libpick="'+esc(f)+'" alt="" loading="lazy"><button data-libdel="'+esc(f)+'" title="このマイ・アイコンを消す">✖</button></span>').join('')+
    avatarLib.filter(f=>!f.startsWith('my-')).map(f=>'<img src="/avatar-lib/'+esc(f)+'" data-libpick="'+esc(f)+'" alt="" loading="lazy">').join('')+
    '<label class="libadd" title="自分の画像を標準アイコンに足す（正方形に切り抜いて保存）">＋<small>マイ・<br>アイコン</small><input type="file" accept="image/*" data-libadd="1" hidden></label></div>':'')).join('')}
 function tkeys(){return [...new Set(Object.keys(avatars).concat(Object.keys(presAv)).filter(k=>k.startsWith('t:')&&threads.some(x=>x.id===k.slice(2))).concat([...tAdd].map(id=>'t:'+id)))]}
 if(sel==='__todo'){const tops=todos.filter(x=>x.parent==null||!todos.some(p=>p.id===x.parent)),kids=id=>todos.filter(c=>c.parent===id).sort((a,b)=>a.done-b.done||a.id-b.id);
  const row=(x,sub)=>{const th=threads.find(t=>t.id===x.thread),ks=sub?[]:kids(x.id),nd=ks.filter(c=>c.done).length,nn=(x.notes||[]).length,op=tOpen.has(x.id);
   return '<div class="todo '+(x.done?'done':'')+(sub?' sub':'')+'">'+(sub?'':'<button class="tg" data-topen="'+x.id+'" title="子タスクと進捗メモ">'+(op?'▼':'▶')+'</button>')+'<input type="checkbox" data-todo="'+x.id+'" '+(x.done?'checked':'')+'><span>#'+x.id+' '+esc(pm(x.text))+(ks.length?' <b class="prog">'+nd+'/'+ks.length+'</b>':'')+(th?' <small>('+esc(th.title)+')</small>':'')+'</span>'+
    '<button data-tnote="'+x.id+'" title="進捗メモ">📝'+(nn?' '+nn:'')+'</button><button data-del="'+x.id+'">削除</button></div>'+
    (tNote.has(x.id)?'<div class="tnotes'+(sub?' sub':'')+'">'+(x.notes||[]).map(n=>'<div class="tn"><small>'+fmt(n.ts)+' · '+esc(n.by==='user'?'あなた':nm(n.by))+'</small><div>'+esc(pm(n.text))+'</div></div>').join('')+'<button class="tadd" data-nadd="'+x.id+'">＋ メモ</button></div>':'')+
    (op&&!sub?ks.map(c=>row(c,true)).join('')+'<div class="todo sub tl"><button class="tadd" data-cadd="'+x.id+'">＋ 子タスク</button></div>':'')};
  $('#msgs').innerHTML=(todos.length?'':'<div class="empty">タスクはまだありません</div>')+tops.sort((a,b)=>a.done-b.done||b.id-a.id).map(x=>row(x,false)).join('');return}
 const list2=msgs[sel]||[];if(list2.length){seen[sel]=list2[list2.length-1].seq;localStorage.setItem('seen',JSON.stringify(seen))}
 const box=$('#msgs'),atBottom=box.scrollHeight-box.scrollTop-box.clientHeight<60;
 box.innerHTML=(tr?roomBar(tr):'')+(list2.length?list2.map(m=>{let acts='';if(m.kind==='permission'&&m.meta&&m.meta.request_id){const answered=list2.some(x=>x.author==='user'&&x.seq>m.seq&&new RegExp('^(y|yes|n|no)\\\\s+'+m.meta.request_id+'$','i').test(x.text.trim()));
  acts=answered?'<div class="h">回答済み</div>':'<div class="acts"><button class="pri" data-verdict="yes '+m.meta.request_id+'">許可</button><button data-verdict="no '+m.meta.request_id+'">拒否</button></div>'}
  const long=m.text.length>500||m.text.split('\\n').length>12,op=exp.has(m.seq),k=avKey(m),small=m.kind==='status'||m.kind==='notice'||m.kind==='relay';
  const anc=anchors.some(a=>a.seq===m.seq);
  return '<div class="row '+m.author+'" id="m'+m.seq+'">'+av(m.author==='user'||m.author==='system'?k:tk(m.thread,k),small?'sm':'')+'<div class="m '+m.author+' '+m.kind+(long?' long':'')+(op?' open':'')+'"><div class="h">'+esc(avName(m,k))+' · '+fmt(m.ts)+(m.text?'<button class="cp" data-copy="'+m.seq+'" title="コピー">📋</button>':'')+(m.text&&m.kind!=='permission'?'<button class="cp" data-quote="'+m.seq+'" title="引用して返信（本文の一部を選んでから押すと、そこだけ引用）">↩</button>':'')+(m.author!=='user'&&m.kind!=='permission'?'<button class="cp'+(waits.some(w=>w.seq===m.seq)?' on':'')+'" data-wadd="'+m.seq+'" title="'+(waits.some(w=>w.seq===m.seq)?'待ちに入っています（押すと待ちから外す）':'待ちに入れる')+'">🙋</button>':'')+'<button class="cp'+(anc?' on':'')+'" data-anchor="'+m.seq+'" title="'+(anc?'アンカー付き（押すとアンカーの一覧へ）':'アンカーを付ける')+'">🔖</button></div>'+qbox(m)+(m.author==='user'?'<div class="body">'+esc(pm(qbody(m)))+'</div>':'<div class="body md">'+md(pm(qbody(m)))+'</div>')+(m.meta&&m.meta.image?'<a href="/files/'+esc(m.meta.image)+'" target="_blank"><img class="img" loading="lazy" src="/files/'+esc(m.meta.image)+'"></a>':'')+(m.meta&&m.meta.attach?'<a class="file" href="/files/'+esc(m.meta.attach)+'?name='+encodeURIComponent(m.meta.name||m.meta.attach)+'" download="'+esc(m.meta.name||m.meta.attach)+'">📄 <span>'+esc(m.meta.name||m.meta.attach)+'</span> <small>'+size(m.meta.size)+'</small></a>':'')+(long?'<button class="more" data-more="'+m.seq+'">'+(op?'たたむ':'続きを読む')+'</button>':'')+acts+'</div></div>'}).join(''):'<div class="empty">まだ投稿はありません</div>');
 stick=scroll||atBottom;if(stick)box.scrollTop=box.scrollHeight}
// 引用リプライ: ↩ で引用を選ぶと入力欄の上に出る。送るときは本文の頭に「［引用: …］」と「> 」の行を付けて送る
// (セッションの Claude にもそのまま届く)。meta.reply に元の seq を残し、画面では引用の箱にして、押すと元の投稿へ飛ぶ
let quote=null;
const QHEAD='［引用: ';
function qbody(m){if(!(m.meta&&m.meta.reply)||!m.text.startsWith(QHEAD))return m.text;const i=m.text.indexOf('\\n\\n');return i<0?m.text:m.text.slice(i+2)}
function qbox(m){if(!(m.meta&&m.meta.reply))return '';return '<div class="qb" data-qjump="'+esc(m.meta.reply)+'"><b>↩ '+esc(pm(nm(m.meta.qname||'')))+'</b> '+esc(pm(m.meta.quote||''))+'</div>'}
function showQuote(){const b=$('#qt');if(!quote){b.hidden=true;b.innerHTML='';return}
 b.hidden=false;b.innerHTML='<span><b>↩ '+esc(pm(nm(quote.name)))+'</b> '+esc(pm(quote.excerpt))+'</span><button data-qx="1" title="引用をやめる">✖</button>'}
function quoteText(text){if(!quote)return {text};const q=quote.excerpt.split('\\n').map(l=>'> '+l).join('\\n');
 return {text:QHEAD+quote.name+' · '+quote.time+'］\\n'+q+'\\n\\n'+text,meta:{reply:String(quote.seq),qname:quote.name,quote:quote.excerpt}}}
$('#qt').onclick=e=>{if(e.target.dataset.qx){quote=null;showQuote()}};
function stickBottom(){const box=$('#msgs');stick=true;box.scrollTop=box.scrollHeight}
// チャット部屋: 参加者は 'm:マシン名' か 't:スレッドID'。roomEdit は参加者の編集中の内容
let roomEdit={id:'',name:'',members:[]};
function roomMem(t){const mem=(t.room&&t.room.members)||[];return bcCands().filter(x=>mem.includes('m:'+x.owner)||mem.includes('t:'+x.id))}
function roomBar(t){const ms=roomMem(t);
 return '<div class="bch"><div class="bct" style="margin-top:0">💬 参加：'+(ms.length?ms.map(x=>'<span class="'+(x.online?'':'off')+'">'+esc(nm(x.owner))+' '+esc(x.title.replace(/^\\[[^\\]]+\\]\\s*/,''))+(x.online?'':'（未接続）')+'</span>').join('、'):'まだいません（👥 で選んでください）')+'</div></div>'}
function renderRoomEdit(){const box=$('#msgs'),has=m=>roomEdit.members.includes(m);
 box.innerHTML='<div class="bce"><label>部屋の名前 <input id="bcname" value="'+esc(roomEdit.name)+'"></label>'+
  '<div class="bct">選んだセッションにだけ届きます。自宅と会社のマシンも、ここで選んだ分だけつながります。</div>'+
  '<h4>マシン（そのマシンのセッション全部）</h4>'+machines.map(n=>'<label class="ck"><input type="checkbox" data-rmem="m:'+esc(n)+'"'+(has('m:'+n)?' checked':'')+'> '+av(n,'sm')+esc(nm(n))+(mgroups[n]==='office'?' <small>会社</small>':'')+'</label>').join('')+
  '<h4>セッション（スレッドごと）</h4>'+bcCands().map(t=>'<label class="ck"><input type="checkbox" data-rmem="t:'+esc(t.id)+'"'+(has('t:'+t.id)?' checked':'')+'> '+(t.online?'🟢 ':'⚪ ')+esc(t.title)+'</label>').join('')+
  '<div class="acts"><button class="pri" data-rsave="1">'+(roomEdit.id?'保存':'部屋を作る')+'</button><button data-rcancel="1">やめる</button></div></div>';
 box.scrollTop=0}
$('#redit').onclick=()=>{const t=threads.find(x=>x.id===sel&&x.room);if(!t)return;roomEdit={id:t.id,name:t.title.replace(/^💬\\s*/,''),members:(t.room.members||[]).slice()};sel='__roomedit';mainKey='';render(true)};
// 一斉送信の画面: 上にグループの選択と送り先、下に送った記録と各セッションの返事
function renderBc(scroll){const box=$('#msgs');
 if(bcEdit){const has=m=>bcEdit.members.includes(m);
  box.innerHTML='<div class="bce"><label>グループ名 <input id="bcname" value="'+esc(bcEdit.name)+'"></label>'+
   '<h4>マシン（そのマシンのセッション全部）</h4>'+machines.map(n=>'<label class="ck"><input type="checkbox" data-mem="m:'+esc(n)+'"'+(has('m:'+n)?' checked':'')+'> '+av(n,'sm')+esc(nm(n))+'</label>').join('')+
   '<h4>セッション（スレッドごと）</h4>'+bcCands().map(t=>'<label class="ck"><input type="checkbox" data-mem="t:'+esc(t.id)+'"'+(has('t:'+t.id)?' checked':'')+'> '+(t.online?'🟢 ':'⚪ ')+esc(t.title)+'</label>').join('')+
   '<div class="acts"><button class="pri" data-bcsave="1">保存</button><button data-bccancel="1">やめる</button>'+(groups.some(g=>g.id===bcEdit.id)?'<button data-bcdel="1">このグループを消す</button>':'')+'</div></div>';
  box.scrollTop=0;return}
 const gs=bcGroups();if(!gs.some(g=>g.id===bcGroup))bcGroup='__all';
 const tg=bcTargets(bcGroup),on=tg.filter(t=>t.online);
 const head='<div class="bch"><div class="bcg">'+gs.map(g=>{const x=bcTargets(g.id);return '<button data-bcg="'+esc(g.id)+'"'+(g.id===bcGroup?' class="pri"':'')+'>'+esc(g.name)+' <small>'+x.filter(t=>t.online).length+'/'+x.length+'</small></button>'}).join('')+
  '<button data-bcnew="1" title="グループを作る">＋</button>'+(groups.some(g=>g.id===bcGroup)?'<button data-bcedit="1" title="このグループを編集">✏</button>':'')+'</div>'+
  '<div class="bct">送り先：'+(tg.length?tg.map(t=>'<span class="'+(t.online?'':'off')+'">'+esc(t.title)+(t.online?'':'（未接続）')+'</span>').join('、'):'なし')+'</div></div>';
 const hist=broadcasts.slice(-30).map(b=>'<div class="bc"><div class="h">📣 '+esc(b.groupName)+' · '+fmt(b.ts)+'</div><div class="body">'+esc(pm(b.text))+'</div>'+
  b.sent.map(s=>{const r=bcReply(s);return '<div class="bcr" data-goto="'+esc(s.thread)+'" data-gseq="'+(r?r.seq:s.seq)+'">'+(r?'✅':'⏳')+' <b>'+esc(s.title)+'</b> '+(r?'<span>'+esc(plain(pm(r.text)).slice(0,120))+'</span>':'<small>返事待ち</small>')+'</div>'}).join('')+
  b.missed.map(s=>'<div class="bcr off">✖ <b>'+esc(s.title)+'</b> <small>未接続で届いていません</small></div>').join('')+'</div>').join('');
 box.innerHTML=head+(hist||'<div class="empty">まだ一斉送信はありません。グループを選んで、下の欄に書いて送ってください（接続中のセッションにだけ届きます）</div>');
 if(scroll||stick)box.scrollTop=box.scrollHeight}
// 画像が読み込まれて高さが変わったら、いちばん下を見ていたときだけ下に合わせる
$('#msgs').addEventListener('load',e=>{if(e.target.tagName==='IMG'&&stick)$('#msgs').scrollTop=$('#msgs').scrollHeight},true);
$('#msgs').addEventListener('scroll',()=>{const b=$('#msgs');stick=b.scrollHeight-b.scrollTop-b.clientHeight<60},{passive:true});
// 「/」で始めると、登録済みのコマンドを候補に出す。候補を押すと入力欄に入り、送信で実行する
function showCmds(){const v=$('#txt').value,box=$('#cmds');
 if(!/^\\/\\S*$/.test(v)){box.hidden=true;return}
 const q=v.slice(1).toLowerCase(),hit=cmds.filter(c=>c.name.toLowerCase().includes(q));
 box.hidden=false;box.innerHTML=hit.length?hit.map(c=>'<div class="c'+(c.online?'':' off')+'" data-cmd="'+esc(c.name)+'"><b>/'+esc(c.name)+'</b> <small>'+esc(c.description||'')+' · '+esc(nm(c.runner))+(c.online?'':'（実行係が未接続）')+'</small></div>').join(''):'<div class="c off"><small>'+(cmds.length?'一致するコマンドがありません':'登録されたコマンドがありません（実行係がつながっていない可能性があります）')+'</small></div>'}
$('#txt').addEventListener('input',showCmds);
$('#cmds').onclick=e=>{const el=e.target.closest('[data-cmd]');if(!el)return;$('#txt').value='/'+el.dataset.cmd;showCmds();$('#txt').focus()};
async function send(text){if(!text.trim())return;
 if(sel==='__bc'){const on=bcTargets(bcGroup).filter(t=>t.online);
  if(!on.length){alert('このグループに接続中のセッションがありません');$('#txt').value=text;return}
  if(!confirm(on.length+' 件のセッションに送ります：\\n'+on.map(t=>'・'+t.title).join('\\n'))){$('#txt').value=text;return}
  const r=await fetch('/api/broadcast',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({group:bcGroup,text})});
  if(!r.ok){const e=await r.json().catch(()=>({}));alert(e.error||('送れませんでした ('+r.status+')'));$('#txt').value=text;return}
  await poll();mainKey='';render(true);return}
 const cm=text.trim().match(/^\\/([A-Za-z0-9_-]+)$/);
 if(cm&&cmds.some(c=>c.name===cm[1])){$('#cmds').hidden=true;
  const r=await fetch('/api/commands/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({command:cm[1],thread:sel==='__todo'?'':sel})});
  if(!r.ok){const e=await r.json().catch(()=>({}));alert(e.error||('実行できませんでした ('+r.status+')'));$('#txt').value=text;return}
  if(sel==='__todo'){sel='commands';localStorage.setItem('sel',sel)}
  await poll();render(true);return}
 if(sel==='__todo')await api('/api/todos',{method:'POST',body:JSON.stringify({text})});
 else{const qt=quoteText(text);await api('/api/threads/'+encodeURIComponent(sel)+'/messages',{method:'POST',body:JSON.stringify({author:'user',kind:'chat',text:qt.text,meta:qt.meta})});quote=null;showQuote()}
 await poll();render(true)}
$('#list').onclick=e=>{const el=e.target.closest('.th');if(!el)return;if(el.dataset.id==='__roomnew'){roomEdit={id:'',name:'新しい部屋',members:[]};sel='__roomedit';$('#wrap').classList.remove('open');mainKey='';render(true);return}if(el.dataset.id!==sel){quote=null;showQuote();clearPend()}sel=el.dataset.id;localStorage.setItem('sel',sel);$('#wrap').classList.remove('open');render(true)};
$('#back').onclick=()=>$('#wrap').classList.add('open');
// スマホ: 上のボタンは ⋯ のメニューにまとめる。どこかを押したら閉じる (メニューのボタンは、その操作のあとに閉じる)
$('#more').onclick=e=>{e.stopPropagation();$('header').classList.toggle('menu')};
document.addEventListener('click',e=>{if(!e.target.closest('#more'))$('header').classList.remove('menu')});
// 定型文: 入力欄が空ならそのまま送る。何か書いてあれば末尾に足す (続けて書いて送れる)。✏ で並びを編集 (｜ 区切り)
$('#qk').onclick=async e=>{const b=e.target.closest('button');if(!b)return;
 if(b.dataset.qedit){const v=prompt('定型文を ｜ で区切って入力（左から順に並びます）',quick.join('｜'));if(v===null)return;
  try{quick=(await api('/api/quick',{method:'POST',body:JSON.stringify({items:v.split(/[|｜]/)})})).quick;render()}catch(err){alert('保存できませんでした: '+err.message)}return}
 const q=quick[Number(b.dataset.q)];if(q==null)return;const ta=$('#txt');
 if(ta.value.trim()){ta.value=ta.value.replace(/\\s*$/,'')+(/[\\n。、！？!?]$/.test(ta.value.trim())?'':' ')+q;ta.focus();return}
 b.disabled=true;try{await send(q)}finally{b.disabled=false}};
$('#exp').onclick=()=>{if(threads.some(x=>x.id===sel))location.href='/api/threads/'+encodeURIComponent(sel)+'/export'};
$('#pres').onclick=()=>{pres=!pres;try{pres?localStorage.setItem('pres','1'):localStorage.removeItem('pres')}catch(e){}mainKey='';render()};
// 読み上げ (この端末だけ。localStorage に覚える): オンのあいだ、開いているスレッドの Claude の新しい返事を読む。
// サーバーの PC の VOICEVOX で作った音声を流し、エンジンが動いていなければブラウザの声で読む
// 読み方 (サーバーに保存。全端末共通): 置き換え → カッコ → 大文字の略語 の順に直す
let ttsCfg={paren:'drop',abc:true,words:[]},ttsOnce=false,profiles=[];
const ABC={A:'エー',B:'ビー',C:'シー',D:'ディー',E:'イー',F:'エフ',G:'ジー',H:'エイチ',I:'アイ',J:'ジェー',K:'ケー',L:'エル',M:'エム',N:'エヌ',O:'オー',P:'ピー',Q:'キュー',R:'アール',S:'エス',T:'ティー',U:'ユー',V:'ブイ',W:'ダブリュー',X:'エックス',Y:'ワイ',Z:'ゼット'};
function yomi(s,cfg){cfg=cfg||ttsCfg;
 for(const w of (cfg.words||[]).slice().sort((a,b)=>b.from.length-a.from.length))s=s.split(w.from).join(w.to);
 // 数字と日本語のあいだの空白を詰める (「15 時」だと「とき」、「37 分」だと「ぶん」と読まれるため)。「15:37」は「15時37分」にする
 s=s.replace(/(?<![\\d:])(\\d{1,2}):(\\d{2})(?![\\d:])/g,(m,h,mi)=>Number(h)<=24&&Number(mi)<60?h+'時'+(mi==='00'?'':Number(mi)+'分'):m)
  .replace(/(\\d)[ \\u3000]+(?=[^\\x00-\\x7F])/g,'$1').replace(/([^\\x00-\\x7F])[ \\u3000]+(?=\\d)/g,'$1');
 if(cfg.paren==='drop'){for(let i=0;i<3;i++)s=s.replace(/（[^（）]*）|\\([^()]*\\)|「[^「」]*」|【[^【】]*】|『[^『』]*』|\\[[^\\[\\]]*\\]/g,'')}
 else if(cfg.paren==='strip')s=s.replace(/[（）()「」【】『』\\[\\]]/g,'、');
 if(cfg.abc)s=s.replace(/(?<![A-Za-z])[A-Z]{1,6}(?![A-Za-z])/g,m=>[...m].map(c=>ABC[c]).join(''));
 // 日本語の前後の空白は全部詰める (空白があると VOICEVOX が区切って読み、音が途切れる)。英単語どうしのあいだの空白は残す
 s=s.replace(/[ \\t\\u00a0\\u2000-\\u200b\\u3000]+(?=[^\\x00-\\x7F])/g,'').replace(/([^\\x00-\\x7F])[ \\t\\u00a0\\u2000-\\u200b\\u3000]+/g,'$1');
 return s}
function renderYomi(scroll){const c=ttsCfg,row='display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0',inp='font:inherit;padding:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)';
 $('#msgs').innerHTML='<div class="empty" style="padding:6px 0 10px;text-align:left">読み上げ（🔊・🗣）の読み方です。全部の端末で共通です。▶ で試しに読めます。</div>'+
  '<div style="'+row+'"><b>カッコ （ ）「 」【 】『 』</b><select id="yparen" style="'+inp+'">'+[['drop','中身ごと読まない'],['strip','記号だけ外して中身は読む'],['keep','そのまま']].map(o=>'<option value="'+o[0]+'"'+(c.paren===o[0]?' selected':'')+'>'+o[1]+'</option>').join('')+'</select></div>'+
  '<div style="'+row+'"><label><input type="checkbox" id="yabc"'+(c.abc?' checked':'')+'> 大文字の英字の略語をつなげて読む（AE → エーイー、PC → ピーシー）</label></div>'+
  '<h4 style="margin:18px 0 4px;color:var(--sub);font-size:13px">読み方の置き換え（書き方 → 読み）</h4>'+
  (c.words.length?'':'<div class="empty" style="text-align:left">まだありません</div>')+
  c.words.map((w,i)=>'<div style="'+row+'"><b>'+esc(w.from)+'</b> → '+esc(w.to)+'<button data-ytest="'+i+'" title="試しに読む">▶</button><button data-ydel="'+i+'" title="消す">🗑</button></div>').join('')+
  '<div style="'+row+'"><input id="yfrom" placeholder="書き方（例: Iさん）" style="'+inp+';width:9em"> → <input id="yto" placeholder="読み（例: あいさん）" style="'+inp+';width:9em"><button id="ytry" title="試しに読む">▶</button><button id="yadd" class="pri">追加</button></div>'+
  '<h4 style="margin:18px 0 4px;color:var(--sub);font-size:13px">試しに読む</h4><div style="'+row+'"><input id="ysample" placeholder="文を入れて ▶" style="'+inp+';flex:1;min-width:12em"><button id="ysay">▶</button></div>';
 const ySave=async p=>{try{ttsCfg=(await api('/api/tts/config',{method:'POST',body:JSON.stringify(Object.assign({},ttsCfg,p))})).ttsCfg;mainKey='';render()}catch(err){alert('保存できませんでした: '+err.message)}};
 $('#yparen').onchange=e=>ySave({paren:e.target.value});$('#yabc').onchange=e=>ySave({abc:e.target.checked});
 $('#yadd').onclick=()=>{const f=$('#yfrom').value.trim(),t=$('#yto').value.trim();if(!f||!t)return;ySave({words:c.words.filter(w=>w.from!==f).concat([{from:f,to:t}])})};
 $('#ytry').onclick=()=>{const f=$('#yfrom').value.trim(),t=$('#yto').value.trim();if(!f)return;ttsSay(yomi(f,Object.assign({},c,{words:c.words.concat(t?[{from:f,to:t}]:[])})))};
 $('#ysay').onclick=()=>{const t=$('#ysample').value.trim();if(t)ttsSay(ttsText(t))};
 for(const b of $('#msgs').querySelectorAll('[data-ydel]'))b.onclick=()=>ySave({words:c.words.filter((_,i)=>i!==Number(b.dataset.ydel))});
 for(const b of $('#msgs').querySelectorAll('[data-ytest]'))b.onclick=()=>ttsSay(yomi(c.words[Number(b.dataset.ytest)].from));
 renderAcc();renderProf();if(scroll)$('#msgs').scrollTop=0}
// アクセント (VOICEVOX のユーザー辞書): 読みを拍に分けて並べ、音が下がる直前の拍を押して決める (0 = 平板: 下がらない)
let yDict=null,yEd={uuid:'',surface:'',pron:'',acc:0};
const kata=s=>String(s||'').replace(/[ぁ-ゖ]/g,c=>String.fromCharCode(c.charCodeAt(0)+0x60)).replace(/\\s/g,'');
const morae=s=>kata(s).match(/.[ァィゥェォャュョヮ]?/g)||[];
const hiMora=(i,a)=>a===0?i>1:a===1?i===1:(i>1&&i<=a);
function accView(p,a){return morae(p).map((m,k)=>'<span style="display:inline-block;padding:0 1px;'+(hiMora(k+1,a)?'border-top:2px solid var(--acc)':'border-bottom:2px solid var(--line)')+'">'+esc(m)+'</span>').join('')}
async function loadDict(){try{yDict=await api('/api/tts/dict')}catch(e){yDict={ok:false}}if(sel==='__yomi'){mainKey='';render()}}
function renderAcc(){const box=document.createElement('div'),row='display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0',inp='font:inherit;padding:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)';
 if(yDict===null){loadDict()}
 box.innerHTML='<h4 style="margin:22px 0 4px;color:var(--sub);font-size:13px">アクセント（イントネーション）</h4><div class="empty" style="padding:0 0 6px;text-align:left">言葉と読み（カタカナかひらがな）を入れて、音が下がる直前の文字を押します。下がらない言葉は「平板」。線が上の文字が高く読まれます。VOICEVOX の声だけに効きます（上の置き換えのあとの文字で探すので、置き換えた言葉は置き換え後の書き方で登録します）。</div>'+
  (yDict===null?'<div class="empty" style="text-align:left">読み込み中…</div>':!yDict.ok?'<div class="empty" style="text-align:left">VOICEVOX につながりません</div>':
   (yDict.words.length?'':'<div class="empty" style="text-align:left">まだありません</div>')+yDict.words.map(w=>'<div style="'+row+'"><b>'+esc(w.surface)+'</b> '+accView(w.pronunciation,w.accent_type)+'<button data-aed="'+esc(w.uuid)+'" title="直す">✏</button><button data-asay="'+esc(w.uuid)+'" title="試しに読む">▶</button><button data-adel="'+esc(w.uuid)+'" title="消す">🗑</button></div>').join('')+
   '<div style="'+row+'"><input id="asurf" placeholder="言葉（例: 掲示板）" style="'+inp+';width:9em" value="'+esc(yEd.surface)+'"><input id="apron" placeholder="読み（例: けいじばん）" style="'+inp+';width:10em" value="'+esc(yEd.pron)+'"></div>'+
   '<div style="'+row+'" id="amora"></div><div style="'+row+'"><button id="asave" class="pri">'+(yEd.uuid?'直して試す ▶':'登録して試す ▶')+'</button>'+(yEd.uuid||yEd.surface?'<button id="anew">新しく</button>':'')+'</div>');
 $('#msgs').appendChild(box);if(!yDict||!yDict.ok)return;
 const draw=()=>{const ms=morae(yEd.pron),n=ms.length;if(yEd.acc>n)yEd.acc=0;$('#amora').innerHTML=n?'<button data-acc="0"'+(yEd.acc===0?' class="pri"':'')+'>平板</button>'+ms.map((m,k)=>'<button data-acc="'+(k+1)+'" title="ここで下がる" style="min-width:2.2em;'+(hiMora(k+1,yEd.acc)?'transform:translateY(-6px)':'')+(yEd.acc===k+1?';outline:2px solid var(--acc)':'')+'">'+esc(m)+'</button>').join(''):''
  for(const b of $('#amora').querySelectorAll('[data-acc]'))b.onclick=()=>{yEd.acc=Number(b.dataset.acc);draw()}};
 draw();$('#apron').oninput=e=>{yEd.pron=e.target.value;draw()};$('#asurf').oninput=e=>{yEd.surface=e.target.value};
 $('#asave').onclick=async()=>{const s=yEd.surface.trim(),p=kata(yEd.pron);if(!s||!p)return alert('言葉と読みを入れてください');
  try{const r=await fetch('/api/tts/dict',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({uuid:yEd.uuid,surface:s,pronunciation:p,accent_type:yEd.acc})});if(!r.ok)throw new Error((await r.text()).slice(0,200))}catch(err){return alert('登録できませんでした（読みはカタカナかひらがなだけにしてください）: '+err.message)}
  yEd={uuid:'',surface:'',pron:'',acc:0};await loadDict();ttsSay(s)};
 const an=$('#anew');if(an)an.onclick=()=>{yEd={uuid:'',surface:'',pron:'',acc:0};mainKey='';render()};
 for(const b of box.querySelectorAll('[data-aed]'))b.onclick=()=>{const w=yDict.words.find(x=>x.uuid===b.dataset.aed);yEd={uuid:w.uuid,surface:w.surface,pron:w.pronunciation,acc:w.accent_type};mainKey='';render()};
 for(const b of box.querySelectorAll('[data-asay]'))b.onclick=()=>{const w=yDict.words.find(x=>x.uuid===b.dataset.asay);ttsSay(w.surface)};
 for(const b of box.querySelectorAll('[data-adel]'))b.onclick=async()=>{try{await api('/api/tts/dict/delete',{method:'POST',body:JSON.stringify({uuid:b.dataset.adel})})}catch(err){alert('消せませんでした: '+err.message)}await loadDict()}}
// 設定画面の ▶: 読み上げがオフでも 1 回だけ読む
async function ttsSay(t){if(!t)return;ttsStop();if(ttsVV===null)await ttsCheck();ttsOnce=true;ttsQ.push(t);ttsRun()}
// 会話プロファイル: スレッドの 🎭 で選ぶ。中身は 📖 の画面で作る (話し方の指示・声・速さ)
function profSel(t){const s=$('#profsel');s.hidden=!t||!!t.room||!profiles.length;if(s.hidden)return;
 const cur=t.profile&&profiles.find(x=>x.id===t.profile)?t.profile:'';
 const h='<option value="">🎭 プロファイルなし</option>'+profiles.map(x=>'<option value="'+esc(x.id)+'">🎭 '+esc(x.name)+'</option>').join('')+(cur?'<option value="__resend">↻ もう一度届ける</option>':'');
 if(s.dataset.h!==h){s.innerHTML=h;s.dataset.h=h}s.value=cur;s.classList.toggle('pri',!!cur);s.title=cur?'会話プロファイル（このセッションの話し方と声）':'このセッションに会話プロファイル（話し方と声）を付ける'}
$('#profsel').onchange=async e=>{const v=e.target.value,t=threads.find(x=>x.id===sel);if(!t)return;
 try{const r=await api('/api/threads/'+encodeURIComponent(t.id)+'/profile',{method:'POST',body:JSON.stringify(v==='__resend'?{profile:t.profile||'',resend:true}:{profile:v})});t.profile=r.profile;mainKey='';render()}catch(err){alert('切り替えられませんでした: '+err.message);profSel(t)}};
let pfNew=false,pfChecked=false;
function renderProf(){const box=document.createElement('div'),row='display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0',inp='font:inherit;padding:6px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)';
 if(ttsVV===null&&!pfChecked){pfChecked=true;ttsCheck().then(()=>{mainKey='';render()})}
 const spd=[0.8,0.9,1,1.1,1.2,1.3,1.4,1.5,1.6,1.7,1.8,1.9,2];
 const list=profiles.concat(pfNew?[{id:'',name:'',rules:'',voice:null,speed:null}]:[]);
 const card=(x,i)=>{const used=threads.filter(t=>x.id&&t.profile===x.id&&!t.archived).map(t=>esc(t.title)).join('、');
  return '<div data-pfi="'+i+'" style="border:1px solid var(--line);border-radius:10px;padding:8px 10px;margin:8px 0">'+
  '<div style="'+row+'"><input data-k="name" value="'+esc(x.name)+'" placeholder="名前（例: 落ち着いた先輩）" style="'+inp+';width:12em">'+
  '<select data-k="voice" style="'+inp+'"><option value="">声: いつもの声</option>'+(ttsVV||[]).map(s=>'<option value="'+s.id+'"'+(x.voice===s.id?' selected':'')+'>'+esc(s.name)+(s.style==='ノーマル'?'':'（'+esc(s.style)+'）')+'</option>').join('')+'</select>'+
  '<select data-k="speed" style="'+inp+'"><option value="">速さ: いつもの速さ</option>'+spd.map(v=>'<option value="'+v+'"'+(x.speed===v?' selected':'')+'>'+v.toFixed(1)+'</option>').join('')+'</select></div>'+
  '<textarea data-k="rules" rows="4" placeholder="話し方・性格の指示を 1 行に 1 つ（例: 敬語で話す / 結論から短く / 絵文字は使わない）" style="'+inp+';width:100%;box-sizing:border-box">'+esc(x.rules)+'</textarea>'+
  '<div style="'+row+'"><button data-pfsave="'+i+'" class="pri">保存</button><button data-pfsay="'+i+'" title="この声と速さで試しに読む">▶</button>'+(x.id?'<button data-pfdel="'+i+'" title="消す">🗑</button>':'<button data-pfcancel="1">やめる</button>')+(used?'<small style="color:var(--sub)">使っているスレッド: '+used+'</small>':'')+'</div></div>'};
 box.innerHTML='<h4 style="margin:22px 0 4px;color:var(--sub);font-size:13px">会話プロファイル（セッションの話し方と声）</h4><div class="empty" style="padding:0 0 6px;text-align:left">スレッドの上の 🎭 で、セッションに割り当てます。割り当てる・中身を直す・外すと、そのセッションに話し方の指示が届きます（新しく起動したセッションは、起動したときにも受け取ります）。声と速さは、そのスレッドの読み上げに使います。</div>'+
  (list.length?'':'<div class="empty" style="text-align:left">まだありません</div>')+list.map(card).join('')+(pfNew?'':'<div style="'+row+'"><button id="pfadd">＋ プロファイルを作る</button></div>');
 $('#msgs').appendChild(box);
 const val=i=>{const c=box.querySelector('[data-pfi="'+i+'"]'),g=k=>c.querySelector('[data-k="'+k+'"]').value;return {id:list[i].id,name:g('name').trim(),rules:g('rules'),voice:g('voice')===''?null:Number(g('voice')),speed:g('speed')===''?null:Number(g('speed'))}};
 const a=$('#pfadd');if(a)a.onclick=()=>{pfNew=true;mainKey='';render()};
 for(const b of box.querySelectorAll('[data-pfcancel]'))b.onclick=()=>{pfNew=false;mainKey='';render()};
 for(const b of box.querySelectorAll('[data-pfsave]'))b.onclick=async()=>{const v=val(Number(b.dataset.pfsave));if(!v.name)return alert('名前を入れてください');
  try{const r=await api('/api/profiles/save',{method:'POST',body:JSON.stringify(v)});profiles=r.profiles;if(!v.id)pfNew=false;mainKey='';render()}catch(err){alert('保存できませんでした: '+err.message)}};
 for(const b of box.querySelectorAll('[data-pfsay]'))b.onclick=()=>{const v=val(Number(b.dataset.pfsay));ttsSay({t:(v.name?yomi(v.name).trim()+'です。':'')+'この声と速さで読み上げます。',sp:v.voice,spd:v.speed})};
 for(const b of box.querySelectorAll('[data-pfdel]'))b.onclick=async()=>{const x=list[Number(b.dataset.pfdel)];if(!confirm('「'+x.name+'」を消しますか？使っているセッションには「外しました」と届きます。'))return;
  try{profiles=(await api('/api/profiles/delete',{method:'POST',body:JSON.stringify({id:x.id})})).profiles;mainKey='';render()}catch(err){alert('消せませんでした: '+err.message)}}}
// 読み上げるセッションはサーバーに持つ (スレッドの speak。🤐/🗣 で切り替え)。🔊 は「この端末で音を出す」だけ。
// 以前の端末ごとの設定 (localStorage の ttsTh) は、サーバーに移してから消す
{const old=JSON.parse(localStorage.getItem('ttsTh')||'[]');if(old.length)setTimeout(async()=>{for(const id of old)try{await api('/api/threads/'+encodeURIComponent(id)+'/speak',{method:'POST',body:JSON.stringify({speak:true})})}catch(e){}try{localStorage.removeItem('ttsTh')}catch(e){}},3000)}
let tts=!!localStorage.getItem('tts'),ttsVV=null,ttsQ=[],ttsBusy=false,ttsGen=0;const ttsAudio=new Audio();
const ttsSp=()=>Number(localStorage.getItem('ttsSp')||8),ttsSpd=()=>Number(localStorage.getItem('ttsSpd')||1.4);
async function ttsCheck(){try{const r=await api('/api/tts/speakers');ttsVV=r.ok?r.speakers:null}catch(e){ttsVV=null}
 const v=$('#ttsv');v.hidden=!(ttsAny()&&ttsVV);if(ttsVV){v.innerHTML=ttsVV.map(s=>'<option value="'+s.id+'">VOICEVOX:'+esc(s.name)+(s.style==='ノーマル'?'':'（'+esc(s.style)+'）')+'</option>').join('');v.value=String(ttsSp())}}
const ttsAny=()=>tts;
function showTts(){const b=$('#tts');b.textContent=tts?'🔊':'🔈';b.classList.toggle('pri',tts);$('#ttsv').hidden=!(ttsAny()&&ttsVV);const s=$('#ttss');s.hidden=!ttsAny();s.value=String(ttsSpd())}
// 読む文: コードブロック・URL・Markdown の記号を外し、長いものは 400 文字ほどで切る
function ttsText(s){s=String(s||'').replace(/\\x60\\x60\\x60[\\s\\S]*?(\\x60\\x60\\x60|$)/g,'。コードは省略します。').replace(/\\x60/g,'').replace(/https?:\\/\\/\\S+/g,'リンク').replace(/\\[(添付[^\\]]*)\\]/g,'')
 .replace(/^\\s*#+\\s*/gm,'').replace(/\\*\\*|__|~~/g,'').replace(/^\\s*([-*・]|\\d+\\.)\\s+/gm,'').replace(/^\\s*>\\s?/gm,'').replace(/\\|/g,'、').replace(/[┌┐└┘├┤─│]+/g,'').trim();
 s=yomi(s).trim();
 if(s.length>400){const c=s.slice(0,400),i=Math.max(c.lastIndexOf('。'),c.lastIndexOf('\\n'));s=(i>150?c.slice(0,i+1):c)+' 以下、省略します。'}return s}
// 文ごとに分けて、前の文を再生しているあいだに次の文の音声を作る (読み始めが速くなる)
function ttsSplit(t){const out=[];let cur='';for(const p of t.split(/(?<=[。！？!?\\n])/)){if(cur&&(cur+p).length>120){out.push(cur);cur=''}cur+=p}if(cur.trim())out.push(cur);return out.map(x=>x.trim()).filter(Boolean)}
async function vvSynth(t,o){const r=await fetch('/api/tts',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:t,speaker:o&&o.sp!=null?o.sp:ttsSp(),speed:o&&o.spd?o.spd:ttsSpd()})});if(!r.ok)throw new Error(r.status);return URL.createObjectURL(await r.blob())}
function playUrl(u){return new Promise((ok,ng)=>{ttsAudio.onended=ok;ttsAudio.onerror=ng;ttsAudio.src=u;ttsAudio.play().catch(ng)}).finally(()=>URL.revokeObjectURL(u))}
function wsSay(t,o){return new Promise(ok=>{if(!window.speechSynthesis)return ok();const u=new SpeechSynthesisUtterance(t);u.lang='ja-JP';u.rate=o&&o.spd?o.spd:ttsSpd();u.onend=u.onerror=()=>ok();speechSynthesis.speak(u)})}
async function ttsRun(){if(ttsBusy)return;ttsBusy=true;const g=ttsGen;
 try{while((ttsAny()||ttsOnce)&&g===ttsGen&&ttsQ.length){const it=ttsQ.shift(),o=typeof it==='string'?{t:it}:it,parts=ttsSplit(o.t);let i=0;
  if(ttsVV){try{let next=vvSynth(parts[0],o);for(;i<parts.length&&g===ttsGen;i++){const u=await next;next=i+1<parts.length?vvSynth(parts[i+1],o):null;if(next)next.catch(()=>{});await playUrl(u)}}catch(e){}}
  for(;i<parts.length&&g===ttsGen;i++)await wsSay(parts[i],o)}}
 finally{ttsBusy=false;if((ttsAny()||ttsOnce)&&g!==ttsGen&&ttsQ.length)ttsRun();else if(!ttsQ.length)ttsOnce=false}}
function ttsStop(){ttsGen++;ttsQ=[];try{speechSynthesis.cancel()}catch(e){}ttsAudio.pause();if(ttsAudio.onended)ttsAudio.onended()}
// 定期取得で届いた新しい書き込みのうち、開いているスレッドの Claude の返事 (進捗・実行許可は読まない)
// 2 分より前の書き込みは読まない (スマホのブラウザを開き直したときなど、止まっていた間の分がまとめて届いても読み上げない)
let ttsFrom=Infinity;
// 読むのは「🔊 がオンで、開いているスレッド」と「🗣 にしたスレッド」。開いていないスレッドは、スレッド名を先に言う
function ttsFeed(ms){if(!ttsAny())return;for(const m of ms)if(m.seq>ttsFrom&&!(Date.now()-m.ts>120000)&&m.author==='claude'&&m.kind!=='status'&&m.kind!=='permission'&&!(m.meta&&(m.meta.dm==='in'||m.meta.room_from))){const open=m.thread===sel&&!$('#wrap').classList.contains('open');
  const th=threads.find(x=>x.id===m.thread);if(!th||!th.speak)continue;const t=ttsText(m.text);if(!t)continue;const pf=th&&th.profile&&profiles.find(x=>x.id===th.profile),say=open||!th?t:yomi(th.title).trim()+'から。'+t;ttsQ.push(pf?{t:say,sp:pf.voice,spd:pf.speed}:say)}
 if(ttsQ.length)ttsRun()}
$('#tts').onclick=()=>{tts=!tts;try{tts?localStorage.setItem('tts','1'):localStorage.removeItem('tts')}catch(e){}
 if(tts){try{speechSynthesis.speak(new SpeechSynthesisUtterance(''))}catch(e){}ttsAudio.play().catch(()=>{});ttsCheck().then(()=>{showTts();ttsQ.push(ttsVV?'この端末で読み上げます。':'この端末で読み上げます。ブラウザの声で読みます。');ttsRun()})}else ttsStop();showTts()};
$('#ttsv').onchange=e=>{try{localStorage.setItem('ttsSp',e.target.value)}catch(err){}ttsStop();ttsQ.push('この声で読みます。');ttsRun()};
$('#ttss').onchange=e=>{try{localStorage.setItem('ttsSpd',e.target.value)}catch(err){}ttsStop();ttsQ.push('この速さで読みます。');ttsRun()};
$('#ttst').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t)return;const on=!t.speak;
 try{const r=await api('/api/threads/'+encodeURIComponent(t.id)+'/speak',{method:'POST',body:JSON.stringify({speak:on})});t.speak=r.speak}catch(err){return alert('切り替えられませんでした: '+err.message)}
 if(on){if(!tts){tts=true;try{localStorage.setItem('tts','1')}catch(e){}}try{speechSynthesis.speak(new SpeechSynthesisUtterance(''))}catch(e){}ttsAudio.play().catch(()=>{});
  ttsCheck().then(()=>{showTts();const pf=t.profile&&profiles.find(x=>x.id===t.profile),w='このセッションを読み上げます。';ttsQ.push(pf?{t:w,sp:pf.voice,spd:pf.speed}:w);ttsRun()})}
 showTts();mainKey='';render()};
showTts();if(ttsAny())ttsCheck().then(showTts);
$('#yomi').onclick=()=>{sel='__yomi';localStorage.setItem('sel',sel);$('#wrap').classList.remove('open');render(true)};
$('#icons').onclick=()=>{sel='__icons';localStorage.setItem('sel',sel);$('#wrap').classList.remove('open');render(true)};
// アイコンの画像: 真ん中を正方形に切り抜いて 256px の PNG にしてから送る (スマホの大きな写真もそのまま選べるように)
async function shrinkAvatar(file){try{const img=await createImageBitmap(file),r=Math.min(img.width,img.height),c=document.createElement('canvas');c.width=c.height=256;
 c.getContext('2d').drawImage(img,(img.width-r)/2,(img.height-r)/2,r,r,0,0,256,256);return await new Promise(ok=>c.toBlob(b=>ok(b||file),'image/png'))}catch(e){return file}}
async function setPresAv(k,f){try{presAv=(await api('/api/pres-avatars',{method:'POST',body:JSON.stringify({key:k,file:f})})).presAvatars||{};mainKey='';render()}catch(err){alert('保存できませんでした: '+err.message)}}
async function setAvatar(k,file){const fd=new FormData();if(file)fd.append('file',await shrinkAvatar(file),'avatar.png');
 const r=await fetch('/api/avatars/'+encodeURIComponent(k),{method:'POST',body:fd});
 if(!r.ok){const e=await r.json().catch(()=>({}));alert('保存できませんでした: '+(e.error||r.status));return}
 avatars=(await r.json()).avatars||{};render()}$('#archl').onclick=()=>{showArch=!showArch;localStorage.setItem('showArch',showArch?'1':'');render()};
$('#arch').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t)return;await api('/api/threads/'+encodeURIComponent(sel)+'/archive',{method:'POST',body:JSON.stringify({archived:!t.archived})});t.archived=!t.archived;render()};
$('#priv').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t)return;
 if(!t.private&&!confirm('「'+t.title+'」をプライベートにします。\\nこの画面と、このスレッドの PC（'+(pres?nm(t.owner)||'PC':(t.owner||t.host||'不明'))+'）だけが読めるようになり、ほかの PC のセッションからは見えなくなります。'))return;
 await api('/api/threads/'+encodeURIComponent(sel)+'/private',{method:'POST',body:JSON.stringify({private:!t.private})});t.private=!t.private;render()};
$('#keep').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t)return;
 if(t.keep&&!confirm('「'+t.title+'」の削除禁止を外します。\\nアーカイブ中なら、'+'30日後の自動削除の対象に戻ります。'))return;
 await api('/api/threads/'+encodeURIComponent(sel)+'/keep',{method:'POST',body:JSON.stringify({keep:!t.keep})});t.keep=!t.keep;render()};
$('#nobk').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t)return;
 if(!t.noBackup&&!confirm('「'+t.title+'」の添付を、これからはバックアップしません。\\nすでにバックアップ済みの添付はそのまま残ります。'))return;
 await api('/api/threads/'+encodeURIComponent(sel)+'/nobackup',{method:'POST',body:JSON.stringify({noBackup:!t.noBackup})});t.noBackup=!t.noBackup;render()};
$('#del').onclick=async()=>{const t=threads.find(x=>x.id===sel);if(!t||t.keep)return;
 if(!confirm('「'+t.title+'」を削除します。\\n'+(pres?'':(t.path||''))+'\\n\\n書き込みと添付画像も消え、元に戻せません。'+(t.online?'\\n（このセッションは接続中です。次に書き込むと新しいスレッドとして作り直されます）':'')))return;
 await api('/api/threads/'+encodeURIComponent(sel)+'/delete',{method:'POST',body:'{}'});delete msgs[sel];sel='__todo';localStorage.setItem('sel',sel);mainKey='';$('#wrap').classList.add('open');await poll();render(true)};
// コピー: http では navigator.clipboard が使えない端末があるので、選択してコピーする方法も使う
async function copyText(s){try{if(navigator.clipboard&&isSecureContext){await navigator.clipboard.writeText(s);return true}}catch(e){}
 const ta=document.createElement('textarea');ta.value=s;ta.setAttribute('readonly','');ta.style.cssText='position:fixed;top:0;left:0;opacity:0;font-size:16px';
 document.body.appendChild(ta);ta.focus();ta.select();ta.setSelectionRange(0,s.length);let ok=false;try{ok=document.execCommand('copy')}catch(e){}ta.remove();return ok}
// アンカー: 投稿の 🔖 で付ける (仮のタイトルを出すので、そのまま OK か直して OK)。付いている投稿の 🔖 はアンカーの一覧を開く
$('#msgs').addEventListener('click',async e=>{const wb=e.target.closest('[data-wadd]');if(!wb)return;e.stopPropagation();const n=Number(wb.dataset.wadd),on=waits.some(w=>w.seq===n);
 try{await api('/api/wait-done',{method:'POST',body:JSON.stringify({seq:n,add:!on})});await poll();mainKey='';render()}catch(err){alert('できませんでした: '+err.message)}},true);
$('#msgs').addEventListener('click',async e=>{const b=e.target.closest('[data-anchor]');if(!b)return;e.stopPropagation();
 const seqN=Number(b.dataset.anchor),m=(msgs[sel]||[]).find(x=>x.seq===seqN);if(!m)return;
 if(anchors.some(a=>a.seq===seqN)){sel='__anchors';localStorage.setItem('sel',sel);render(true);return}
 const title=prompt('アンカーのタイトル',autoTitle(m));if(title===null)return;
 try{const a=await api('/api/anchors',{method:'POST',body:JSON.stringify({seq:seqN,title})});anchors.push(a);render()}catch(err){alert('付けられませんでした: '+err.message)}},true);
// アンカーから元の投稿へ飛ぶ。手元に読み込んでいない古い投稿なら、そのスレッドを読み込み直す
async function jump(a){sel=a.thread;localStorage.setItem('sel',sel);$('#wrap').classList.remove('open');
 if(!(msgs[sel]||[]).some(m=>m.seq===a.seq)&&threads.some(t=>t.id===sel)){try{const r=await api('/api/threads/'+encodeURIComponent(sel)+'/messages?after=0&limit=5000');
  const have=new Set((msgs[sel]||[]).map(m=>m.seq));msgs[sel]=(msgs[sel]||[]).concat(r.messages.filter(m=>!have.has(m.seq))).sort((x,y)=>x.seq-y.seq)}catch(e){}}
 mainKey='';render(false);const el=document.getElementById('m'+a.seq);
 if(!el){alert('元の投稿は消えています。\\n\\n'+a.excerpt);return}
 stick=false;el.scrollIntoView({block:'center'});el.classList.add('hl');setTimeout(()=>el.classList.remove('hl'),2500)}
// ↩: その投稿を引用して返信する。投稿の中の文字を選んでいれば、選んだところだけ引用する
$('#msgs').addEventListener('click',e=>{const qj=e.target.closest('[data-qjump]');
 if(qj){e.stopPropagation();const sq=Number(qj.dataset.qjump),src=(msgs[sel]||[]).find(x=>x.seq===sq);jump({thread:sel,seq:sq,excerpt:src?src.text:''});return}
 const b=e.target.closest('[data-quote]');if(!b)return;e.stopPropagation();
 const m=(msgs[sel]||[]).find(x=>x.seq===Number(b.dataset.quote));if(!m)return;
 const row=document.getElementById('m'+m.seq),sl=window.getSelection(),st=sl&&sl.rangeCount&&row&&row.contains(sl.anchorNode)?sl.toString().trim():'';
 let ex=st||plain(qbody(m)).replace(/\\n{2,}/g,'\\n').trim();if(ex.length>200)ex=ex.slice(0,200)+'…';
 const k=avKey(m);quote={seq:m.seq,name:m.author==='user'?'あなた':avName(m,k).replace(/ · 自動通知$/,'')+(m.author==='hook'?'（自動通知）':''),time:fmt(m.ts),excerpt:ex};
 if(pres&&k&&!k.startsWith('__'))quote.name=m.author==='hook'?k+'（自動通知）':k;
 showQuote();$('#txt').focus()},true);
$('#msgs').addEventListener('click',async e=>{const b=e.target.closest('[data-copy]');if(!b)return;e.stopPropagation();
 const m=(msgs[sel]||[]).find(x=>x.seq===Number(b.dataset.copy));if(!m)return;const ok=await copyText(m.text);b.textContent=ok?'✅':'❌';setTimeout(()=>{b.textContent='📋'},1200)},true);
$('#msgs').onclick=async e=>{const v=e.target.dataset.verdict,d=e.target.dataset.del,mo=Number(e.target.dataset.more),ad=e.target.dataset.avdel;
 // 一斉送信の画面の操作
 const bd=e.target.closest('button')?e.target.closest('button').dataset:{};
 if(bd.rcancel){const back=roomEdit.id;sel=back||'__todo';mainKey='';render(true);return}
 if(bd.rsave){const name=($('#bcname').value||'').trim();if(!name){alert('部屋の名前を入れてください');return}
  try{const r=await api('/api/rooms',{method:'POST',body:JSON.stringify({id:roomEdit.id,name,members:roomEdit.members})});
   sel=r.id;localStorage.setItem('sel',sel);mainKey='';await poll();render(true)}catch(err){alert('保存できませんでした: '+err.message)}return}
 if(bd.bcg){bcGroup=bd.bcg;localStorage.setItem('bcGroup',bcGroup);render();return}
 if(bd.bcnew){bcEdit={id:'',name:'新しいグループ',members:[]};mainKey='';render();return}
 if(bd.bcedit){const g=groups.find(x=>x.id===bcGroup);if(g){bcEdit=JSON.parse(JSON.stringify(g));mainKey='';render()}return}
 if(bd.bccancel){bcEdit=null;mainKey='';render();return}
 if(bd.bcsave||bd.bcdel){const name=($('#bcname').value||'').trim()||'グループ';
  if(bd.bcdel&&!confirm('グループ「'+bcEdit.name+'」を消します（送った記録は残ります）'))return;
  let list=groups.filter(g=>g.id!==bcEdit.id);if(bd.bcsave)list=bcEdit.id?groups.map(g=>g.id===bcEdit.id?{...bcEdit,name}:g):list.concat([{name,members:bcEdit.members}]);
  try{groups=(await api('/api/groups',{method:'POST',body:JSON.stringify({groups:list})})).groups;
   if(bd.bcsave&&!bcEdit.id)bcGroup=groups[groups.length-1].id;else if(bd.bcdel)bcGroup='__all';localStorage.setItem('bcGroup',bcGroup);bcEdit=null;mainKey='';render()}catch(err){alert('保存できませんでした: '+err.message)}return}
 const go=e.target.closest('[data-goto]');if(go){await jump({thread:go.dataset.goto,seq:Number(go.dataset.gseq),excerpt:''});return}
 const lf=e.target.dataset.libfor,lp=e.target.dataset.libpick;
 if(lf){libFor=libFor===lf?'':lf;render();return}
 const ldl=e.target.dataset.libdel;if(ldl){e.stopPropagation();if(!confirm('このマイ・アイコンを標準アイコンから消します（いつものアイコンに使っている分は消えません）'))return;
  try{const r=await api('/api/avatar-lib/'+encodeURIComponent(ldl)+'/delete',{method:'POST',body:'{}'});avatarLib=r.avatarLib||[];presAv=r.presAvatars||{};mainKey='';render()}catch(err){alert('消せませんでした: '+err.message)}return}
 if(lp&&libFor&&pres){const k=libFor;libFor='';await setPresAv(k,lp);return}
 const pd=e.target.dataset.presdel;if(pd){await setPresAv(pd,'');return}
 if(lp&&libFor){const k=libFor;try{const b=await (await fetch('/avatar-lib/'+encodeURIComponent(lp))).blob();libFor='';await setAvatar(k,b)}catch(err){alert('設定できませんでした: '+err.message)}return}
 if(ad){if(confirm(lbl(ad)+(ad.startsWith('t:')?' のアイコンを外して、マシンのアイコンに戻します':' のアイコンを元（頭文字）に戻します')))await setAvatar(ad,null);return}
 const ar=e.target.dataset.anren,adl=e.target.dataset.andel;
 if(ar){const a=anchors.find(x=>x.id===Number(ar));const t=a&&prompt('アンカーのタイトル',a.title);if(t&&t.trim()){await api('/api/anchors/'+ar,{method:'POST',body:JSON.stringify({title:t})});a.title=t.trim();render()}return}
 if(adl){const a=anchors.find(x=>x.id===Number(adl));if(a&&confirm('アンカー「'+a.title+'」を消します（元の投稿は消えません）')){await api('/api/anchors/'+adl,{method:'POST',body:JSON.stringify({delete:true})});anchors=anchors.filter(x=>x!==a);render()}return}
 const wd=e.target.dataset.wdone;if(wd){try{await api('/api/wait-done',{method:'POST',body:JSON.stringify({seq:Number(wd)})});waits=waits.filter(x=>x.seq!==Number(wd));render()}catch(err){alert('消せませんでした: '+err.message)}return}
 const wj=e.target.closest('[data-wjump]');if(wj){const w=waits.find(x=>x.seq===Number(wj.dataset.wjump));if(w)await jump({thread:w.thread,seq:w.seq,excerpt:w.text});return}
 const jc=e.target.closest('[data-jump]');if(jc){const a=anchors.find(x=>x.id===Number(jc.dataset.jump));if(a)await jump(a);return}
 const ds=e.target.dataset;
 if(ds.topen){const n=Number(ds.topen);tOpen.has(n)?tOpen.delete(n):tOpen.add(n);try{localStorage.setItem('tOpen',JSON.stringify([...tOpen]))}catch(err){}render();return}
 if(ds.tnote){const n=Number(ds.tnote);tNote.has(n)?tNote.delete(n):tNote.add(n);render();return}
 if(ds.cadd){const t=prompt('子タスク');if(t&&t.trim()){try{await api('/api/todos',{method:'POST',body:JSON.stringify({text:t.trim(),parent:Number(ds.cadd)})});await poll();render()}catch(err){alert('追加できませんでした: '+err.message)}}return}
 if(ds.nadd){const t=prompt('進捗メモ');if(t&&t.trim()){try{await api('/api/todos/'+ds.nadd,{method:'POST',body:JSON.stringify({note:t.trim()})});await poll();render()}catch(err){alert('書けませんでした: '+err.message)}}return}
 if(mo){exp.has(mo)?exp.delete(mo):exp.add(mo);render();return}
 if(v)await send(v);
 if(d){const nk=todos.filter(c=>c.parent===Number(d)).length;if(nk&&!confirm('子タスク '+nk+' 件も一緒に消えます。消しますか？'))return;await api('/api/todos/'+d,{method:'POST',body:JSON.stringify({delete:true})});await poll();render()}};
$('#msgs').onchange=async e=>{const mem=e.target.dataset.mem;
 const rm=e.target.dataset.rmem;if(rm){roomEdit.name=($('#bcname').value||roomEdit.name);roomEdit.members=roomEdit.members.filter(x=>x!==rm);if(e.target.checked)roomEdit.members.push(rm);return}
 if(mem&&bcEdit){bcEdit.members=bcEdit.members.filter(x=>x!==mem);if(e.target.checked)bcEdit.members.push(mem);return}
 if(e.target.id==='tadd'){const id=e.target.value;if(id){tAdd.add(id);mainKey='';render()}return}
 if(e.target.dataset.libadd){const f=e.target.files&&e.target.files[0];e.target.value='';if(!f)return;
  const fd=new FormData();fd.append('file',await shrinkAvatar(f),'my.png');const r=await fetch('/api/avatar-lib',{method:'POST',body:fd});
  if(!r.ok){const x=await r.json().catch(()=>({}));alert('追加できませんでした: '+(x.error||r.status));return}
  avatarLib=(await r.json()).avatarLib||[];mainKey='';render();return}
 const ak=e.target.dataset.av;if(ak){const f=e.target.files&&e.target.files[0];e.target.value='';if(f)await setAvatar(ak,f);return}
 const id=e.target.dataset.todo;if(!id)return;const rest=todos.filter(c=>c.parent===Number(id)&&!c.done).length;
 const cascade=e.target.checked&&rest>0&&confirm('残りの子タスク '+rest+' 件も一緒に完了にしますか？（キャンセルで親だけ完了）');
 await api('/api/todos/'+id,{method:'POST',body:JSON.stringify({done:e.target.checked,cascade})});await poll();render()};
// 添付はすぐ送らず、入力欄の上に並べる (✕ で外せる)。送信ボタンで本文と一緒にまとめて送る
let pend=[];
function showPend(){const b=$('#pend');b.hidden=!pend.length;
 b.innerHTML=pend.map((p,i)=>'<div class="pf">'+(p.url?'<img src="'+p.url+'">':'📄<br>'+esc(p.f.name||'ファイル'))+'<button type="button" data-unpend="'+i+'" title="外す">✕</button></div>').join('')}
$('#pv').onclick=()=>{$('#pv').hidden=true;$('#pv img').removeAttribute('src')};
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('#pv').hidden)$('#pv').onclick()});
function clearPend(){for(const p of pend)if(p.url)URL.revokeObjectURL(p.url);pend=[];showPend()}
$('#pend').onclick=e=>{if(e.target.tagName==='IMG'){$('#pv img').src=e.target.src;$('#pv').hidden=false;return}const i=e.target.dataset.unpend;if(i===undefined)return;const p=pend.splice(Number(i),1)[0];if(p&&p.url)URL.revokeObjectURL(p.url);showPend()};
function upload(files){files=[...files];if(!files.length||sel==='__wait'||sel==='__icons'||sel==='__yomi'||sel==='__anchors'||sel==='__bc')return;
 if(sel==='__todo'){alert('ファイルはスレッドに送れます（タスクには添付できません）');return}
 if(files.some(f=>f.size>50*1048576)){alert('50MB より大きいファイルは送れません');return}
 for(const f of files)pend.push({f,url:f.type.startsWith('image')?URL.createObjectURL(f):''});showPend();$('#txt').focus()}
async function sendPend(){const files=pend.map(p=>p.f);
 const fd=new FormData();for(const f of files)fd.append('file',f);fd.append('text',$('#txt').value);
 const r=await fetch('/api/threads/'+encodeURIComponent(sel)+'/upload',{method:'POST',body:fd});
 if(!r.ok){const e=await r.json().catch(()=>({}));alert('送れませんでした: '+(e.error||r.status));return}
 clearPend();$('#txt').value='';await poll();render(true)}
$('#file').onchange=e=>{upload(e.target.files);e.target.value=''};
$('#txt').onpaste=e=>{const fs=[...(e.clipboardData?e.clipboardData.files:[])];if(fs.length){e.preventDefault();upload(fs)}};
// PC ではファイルを画面にドラッグ＆ドロップしても送れる
$('#main').addEventListener('dragover',e=>{if(!sel.startsWith('__'))e.preventDefault()});
$('#main').addEventListener('drop',e=>{if(sel==='__todo'||!e.dataTransfer.files.length)return;e.preventDefault();upload(e.dataTransfer.files)});
$('#f').onsubmit=e=>{e.preventDefault();if(pend.length){$('#cmds').hidden=true;sendPend();return}const v=$('#txt').value;$('#txt').value='';$('#cmds').hidden=true;send(v)};
$('#txt').onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();$('#f').requestSubmit()}};
if(innerWidth<=720)$('#wrap').classList.add('open');poll().then(()=>render(true));setInterval(()=>{if(!busy)poll()},3000);
</script></body></html>`
