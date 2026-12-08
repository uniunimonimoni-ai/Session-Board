#!/usr/bin/env bun
// Claude Code の hooks から呼ぶスクリプト。Stop (応答終了)・StopFailure (API エラーで止まった: ログイン切れ・上限など)・
// Notification (確認待ちなど) を掲示板に投稿する。
// Channel を使わない VS Code 拡張のセッションでも動く。失敗しても Claude Code の動作は止めない。
import { existsSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { api, loadConfig, sessionDir, sessionIdentity, threadKey } from './lib'

const MAX_LEN = 15000 // 画面側で長文は折りたたむので、ほぼ全文を送る (サーバー上限は 20000)

function lastAssistantText(transcriptPath?: string): string {
  if (!transcriptPath || !existsSync(transcriptPath)) return ''
  const lines = readFileSync(transcriptPath, 'utf8').trim().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i])
      if (e.type !== 'assistant') continue
      const c = e.message?.content
      const text = Array.isArray(c) ? c.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n') : String(c ?? '')
      if (text.trim()) return text
    } catch {}
  }
  return ''
}

export async function runHook(raw: string) {
  try {
    const input = JSON.parse(raw || '{}')
    const event = input.hook_event_name as string
    const cfg = loadConfig()
    const { name, label } = sessionIdentity(cfg)
    const t = threadKey(sessionDir(input.cwd ?? process.cwd()), name, label)

    let text = ''
    let kind = 'status'
    let meta: Record<string, string> | undefined
    if (event === 'Notification') {
      text = `🔔 ${input.message ?? '通知'}`
      kind = 'notice'
    } else if (event === 'StopFailure') {
      // error: authentication_failed / oauth_org_not_allowed / rate_limit / billing_error / server_error など
      const err = String(input.error ?? 'unknown')
      const alert = /authentication|oauth|credential/.test(err) ? 'login' : err === 'rate_limit' ? 'limit' : /billing|account_on_hold/.test(err) ? 'billing' : 'error'
      const head = { login: '🔑 ログインが必要です（Claude Code で /login してください）', limit: '⏳ 使用量の上限で止まりました', billing: '💳 支払い・アカウントの問題で止まりました', error: '⚠ エラーで止まりました' }[alert]
      const detail = [input.last_assistant_message, input.error_details].filter(Boolean).join(' / ')
      text = `${head}\n\n${err}${detail ? ': ' + String(detail).slice(0, 500) : ''}`
      kind = 'notice'
      meta = { alert }
    } else if (event === 'Stop' && !input.stop_hook_active) {
      let body = String(input.last_assistant_message ?? '') || lastAssistantText(input.transcript_path)
      if (body.length > MAX_LEN) body = body.slice(0, MAX_LEN) + ' …'
      text = `✅ 応答が終わりました${body ? '\n\n' + body : ''}`
    }

    if (text) {
      await api(cfg, '/api/threads', {
        method: 'POST',
        body: JSON.stringify({ id: t.id, title: t.title, path: t.path, host: hostname() }),
      }, 3000)
      await api(cfg, `/api/threads/${encodeURIComponent(t.id)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ author: 'hook', kind, text, ...(meta ? { meta } : {}) }),
      }, 3000)
    }
  } catch (e) {
    console.error('[claude-board hook]', (e as Error).message)
  }
}

// 「bun hook.ts」と直接呼ばれたとき (掲示板サーバーの PC の hooks はこの形)
if (import.meta.main) { await runHook(await Bun.stdin.text()); process.exit(0) }

