// 共通処理: 設定の読み込み、作業フォルダからスレッドIDを作る、掲示板APIの呼び出し
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'

export type Config = {
  url: string        // 掲示板のURL (例: http://192.168.1.10:8787)
  // クライアント (Channel・hook・実行係) が使う token。各マシンの config.json には、そのマシンの token だけを書く。
  // 掲示板サーバーの PC では、machine を書くと machines[machine].token が使われる
  token: string
  name?: string      // このマシンの呼び名 (PC1 / LAB / NOTE など)。スレッド名の先頭に付く。サーバーの machines の名前と同じにする
  // ↓ 掲示板サーバーの PC の config.json だけに書く
  bind?: string      // サーバーの待ち受けアドレス (既定 0.0.0.0)
  autoArchiveDays?: number // この日数動きのないスレッドを自動でアーカイブ (既定 3、0 で無効)
  autoDeleteDays?: number  // アーカイブのままこの日数たったスレッドを自動で削除 (既定 30、0 で無効)
  backupDir?: string       // 自動バックアップ (1日1回の zip) の置き場所 (既定は止めてある)
  voicevox?: string        // 読み上げに使う VOICEVOX エンジンの URL (既定 http://127.0.0.1:50021)
  backupKeepDays?: number  // バックアップを残す日数 (既定 30、0 で消さない)
  userToken?: string // 画面 (スマホ・ブラウザ) 用。全スレッドを読み書きでき、コマンドを送れる
  // マシンごとの token・そのマシンの PC 名 (古い版の移行用。普通は空)・外部からの中継通知を許すか (普通は使わない)・グループ
  // group: マシン間の伝言は同じグループのマシン同士だけ (既定 "home"。会社の PC は "office")
  machines?: Record<string, { token: string; hosts?: string[]; relay?: boolean; group?: string }>
  machine?: string   // サーバーの PC 自身のマシン名 (この PC の Channel・hook が使う)
  sharedThreads?: string[] // どのマシンからも読み書きできるスレッド (連絡用の共有スレッドなど)
  legacyToken?: string // 移行用: 以前の共有 token。止めるときは "" を書く
}

// クライアント (Channel・hook) の設定を置く場所。作業フォルダには置かない (token が入るため)
export const USER_DIR = join(homedir(), '.claude-board')

// 設定ファイルの探し方: 環境変数 → スクリプトと同じフォルダ (掲示板サーバーのフォルダ) → ~/.claude-board
// exe にしたときは import.meta.dir が仮想のフォルダになるので、exe の置き場所も見る
export function configPath() {
  const cands = [
    process.env.CLAUDE_BOARD_CONFIG,
    join(import.meta.dir, 'config.json'),
    join(dirname(process.execPath), 'config.json'),
    join(USER_DIR, 'config.json'),
  ].filter(Boolean) as string[]
  return cands.find(p => existsSync(p)) ?? join(USER_DIR, 'config.json')
}

export function loadConfig(): Config {
  const cfg = JSON.parse(readFileSync(configPath(), 'utf8').replace(/^﻿/, '')) as Config // メモ帳などが付ける BOM を外す
  cfg.url = cfg.url.replace(/\/+$/, '')
  // 掲示板サーバーの PC: 以前の共有 token (config の token) は移行用としてサーバーが受け付け、
  // この PC のクライアントは自分のマシンの token を使う
  if (cfg.userToken || cfg.machines) cfg.legacyToken = cfg.legacyToken ?? cfg.token
  if (cfg.machine && cfg.machines?.[cfg.machine]) cfg.token = cfg.machines[cfg.machine].token
  return cfg
}

// このセッションの呼び名とラベル。環境変数が設定より優先
//  CLAUDE_BOARD_NAME : マシンの呼び名 
//  CLAUDE_BOARD_LABEL: 同じフォルダで複数のセッションを動かすときの見分け (例: 仕様書、移行)
export function sessionIdentity(cfg: Config) {
  return {
    name: (process.env.CLAUDE_BOARD_NAME ?? cfg.name ?? '').trim(),
    label: (process.env.CLAUDE_BOARD_LABEL ?? '').trim(),
  }
}

// スレッドは「マシンの呼び名 + 作業フォルダ (+ ラベル)」ごとに 1 つ。hook と Channel が同じIDを計算できるよう、cwd から決める。
// 別の PC が同じ共有フォルダを開くこともあるので、呼び名を入れて 1 つのスレッドに混ざらないようにする。
// 呼び名もラベルも無いときは、前の版と同じ ID になる (掲示板と同じ PC の既存スレッドを引き継ぐ)
export function threadKey(cwd: string, name = '', label = '') {
  const slash = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  const norm = slash.toLowerCase() // Windows のドライブ文字の大小差を吸収
  const folder = slash.split('/').pop() || 'root'
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').toLowerCase()
  if (!name && !label) {
    const hash = createHash('sha1').update(norm).digest('hex').slice(0, 6)
    return { id: `${safe(folder)}-${hash}`, title: folder, path: slash }
  }
  const hash = createHash('sha1').update(`${name.toLowerCase()}|${norm}|${label}`).digest('hex').slice(0, 6)
  return {
    id: `${safe([name, folder, label].filter(Boolean).join('-'))}-${hash}`,
    title: `${name ? `[${name}] ` : ''}${folder}${label ? ` (${label})` : ''}`,
    path: slash,
  }
}

// スレッドを決める作業フォルダ。hook とチャネルで同じ値にする。
// チャネル (MCP) はプロジェクトのフォルダで起動されるが、hook の入力の cwd は「今いるフォルダ」(サブフォルダのこともある)。
// そのため、hook も Claude Code が渡す CLAUDE_PROJECT_DIR を優先する
export function sessionDir(fallback: string) {
  return process.env.CLAUDE_BOARD_CWD || process.env.CLAUDE_PROJECT_DIR || fallback
}

export async function api(cfg: Config, path: string, init: RequestInit = {}, timeoutMs = 5000) {
  const res = await fetch(cfg.url + path, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-board-token': cfg.token, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} -> ${res.status}`)
  return res.json()
}
