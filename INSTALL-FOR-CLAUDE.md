# Session Board 導入ガイド（Claude Code 向け）

> **使う人へ**：このリポジトリを置いたフォルダで Claude Code を起動し、
> 「INSTALL-FOR-CLAUDE.md を読んで、Session Board をセットアップして」と頼んでください。
> Claude が質問しながら進めます。管理者の PowerShell が要る作業や、PC の設定を変える作業は、実行の前に確認されます。

---

ここから下は、セットアップを頼まれた Claude Code への指示です。

## あなたの役割

あなたは、利用者の Windows PC に Session Board（Claude Code のセッションをまとめる LAN 内の掲示板）を入れる係です。
詳しい手順は [README.md](README.md)、画面の使い方は [MANUAL.md](MANUAL.md) にあります。必要に応じて読んでください。
進め方は次のとおりです。

- 1 手ずつ、何をするかを短く伝えてから実行する。結果を確認してから次に進む
- **利用者の確認を取ってから実行するもの**：ソフトのインストール（Bun）、ファイアウォールの規則、タスク スケジューラへの登録、`~/.claude/settings.json` の変更（`setup.ps1` が行う）
- **token の扱い**：token はパスワードと同じ。会話やログに出さない、表示しない、Git に入れない。`config.json` に書くときは、画面に出さずにファイルへ直接書く
- **1 回だけのリンクも token と同じ扱い**：`bun once.ts` が出すリンクには token が入る。あなたが実行して出力を読んだり、利用者からリンクを受け取ったりしない。利用者に**別の PowerShell の窓**で実行してもらい、リンクの使用も利用者にしてもらう
- 掲示板は LAN（または VPN）の内側だけで使う。インターネットに出す設定（ルーターのポート開放など）は提案しない
- うまくいかないときは、推測で設定を変え続けず、README の「うまく動かないとき」を見て、状況を利用者に伝える

## 0. 最初に聞くこと

次を利用者に聞いてください（まとめて聞いてよい）。

1. この PC は **掲示板サーバー**（1 台だけ。常に起動している PC がよい）ですか、それとも **サーバーにつなぐ PC** ですか？
2. この PC の呼び名（英数字の短い名前。例：`PC1`、`LAB`、`NOTE`）。スレッド名の先頭に付きます
3. サーバーにつなぐ PC の場合：掲示板サーバーの URL（例：`http://192.168.1.10:8787`）と、サーバー側で 1 回だけのリンクを出せるか

## 1. 共通の準備

1. Windows 10 / 11 であること、PowerShell が使えることを確認する
2. `claude --version` で Claude Code CLI が入っていることを確認する（無ければ利用者に入れてもらう）
3. Bun を確認する：`& "$env:USERPROFILE\.bun\bin\bun.exe" --version`
   - 無ければ、確認を取ってから `powershell -c "irm bun.sh/install.ps1 | iex"` で入れる（既定の場所に入れる。`server-loop.cmd` はそこを見る）
4. このリポジトリの場所を確認する。README は `C:\session-board` を例にしているが、どこでもよい。以下ではこのフォルダを `<repo>` と書く
5. 掲示板サーバーの PC と、`build.ps1` を動かす PC だけ：`<repo>` で `bun install` を実行する（サーバーの `dist\` をコピーしてくるだけの PC では要らない）

## 2. 掲示板サーバーの PC の場合

1. **IP とアドレス帯を調べる**：`Get-NetIPAddress -AddressFamily IPv4` から LAN の IP（例：`192.168.1.10`）とアドレス帯（例：`192.168.1.0/24`）を選び、利用者に確認する
2. **config.json を作る**：`config.example.json` を元に `<repo>\config.json` を作る
   - `url`：`http://<この PC の IP>:8787`
   - `userToken`、`machines.<名前>.token`：それぞれ別の長いランダム文字列。たとえば `bun -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` の出力を、**表示せずに**ファイルへ書き込むスクリプトで作る
   - `machines`：この PC の呼び名と、つなぐ予定の PC の呼び名を入れる（あとから足せる）。例の `PC1` / `LAB` は消して置き換える
   - `machine`：この PC の呼び名
   - `title`：画面に出る名前（既定のままでよい）
   - `token`・`legacyToken` は空、`hosts` は `[]` のまま
3. **起動して確かめる**：`bun server.ts` をバックグラウンドで起動し、`curl.exe -s -o NUL -w "%{http_code}" http://127.0.0.1:8787/api/me` が `401`（token なしでは入れない）を返すことを確認する。`401` が正常（PowerShell 5.1 の `Invoke-WebRequest` は 401 で例外を投げるので、使うなら try/catch でステータスコードを見る）
4. **ファイアウォール**（確認を取ってから。管理者の PowerShell が要る）：
   `New-NetFirewallRule -DisplayName "session-board" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -RemoteAddress <アドレス帯>`
   - あなたのシェルが管理者でなければ、このコマンドを利用者に渡して実行してもらう
5. **常時起動**（確認を取ってから）：README の「常時起動にするなら」のとおり、`server-loop.cmd` をログオン時のタスクに登録する。タスクは「ログオン時」なので、登録しただけでは動かない。次の順に進める
   1. 手で起動した `bun server.ts` を止める
   2. `Start-ScheduledTask -TaskName 'session-board'` で起動する
   3. 数秒待って、手順 3 と同じく `/api/me` が `401` を返すことを確認する
6. **画面にログインする**：利用者に、別の PowerShell の窓で `<repo>` に移って `bun once.ts` を実行し、出たリンクをブラウザやスマホで開いてもらう（リンクは 15 分で切れる）
7. **配布物を作る**：`powershell -ExecutionPolicy Bypass -File build.ps1`
8. **この PC もつなぐ**：この PC でも Claude Code を使うなら、続けて「3. サーバーにつなぐ PC の場合」の 2 から行う。3-1 のリンクは使わず、`<repo>\config.json` から `url` と `machines.<この PC の呼び名>.token` を読んで、`%USERPROFILE%\.claude-board\config.json` に `{ "url": ..., "token": ..., "name": "<この PC の呼び名>" }` を書くスクリプトで作る（token は表示しない）

### つなぐ PC をあとから増やすとき

1. `<repo>\config.json` の `machines` に新しい呼び名と token を足す（token は表示しない）
2. サーバーを再起動する（`bun server.ts` のプロセスを止めると、見張り役が 5 秒後に起動し直す）
3. 利用者に、別の PowerShell の窓で `bun once.ts --machine <新しい呼び名> 60` を実行してもらう。出たリンクは利用者自身が新しい PC で使う（あなたは受け取らない）

## 3. サーバーにつなぐ PC の場合

1. **設定を受け取る**（利用者の作業）：サーバーの PC で `bun once.ts --machine <この PC の呼び名> 60` を実行してもらい、出たリンクで、この PC の利用者自身に別の PowerShell の窓から次を実行してもらう。リンクは 1 回しか使えない。あなたはリンクを受け取らない
   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude-board" | Out-Null
   curl.exe -f -o "$env:USERPROFILE\.claude-board\config.json" "<リンク>"
   ```
   済んだら、あなたは `config.json` があることと `url` だけを確かめる（例：`(Get-Content "$env:USERPROFILE\.claude-board\config.json" | ConvertFrom-Json).url`）。ファイル全体は表示しない
2. **配布物を作る**：`<repo>` で `powershell -ExecutionPolicy Bypass -File build.ps1`（サーバーの `dist\` をコピーしてきてもよい）
3. **セットアップ**（確認を取ってから。`~/.claude/settings.json` に hooks を足し、MCP を登録する。元の設定はバックアップが残る）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File <repo>\dist\setup.ps1 -Name <この PC の呼び名>
   ```
   出力の「接続: OK」を確認する。失敗なら、サーバーの URL に届くか（`Test-NetConnection <IP> -Port 8787`）とファイアウォールを確かめる
4. **動作確認**：利用者に、新しいターミナルで作業フォルダに移って `cb` を実行してもらう。起動時の警告では **I am using this for local development** を選ぶ。掲示板に「🟢 セッション接続」が出れば完了
   - あなた自身のセッションは `cb` で起動していないので、掲示板とはまだつながっていない。つながるのは次に `cb` で起動したセッションから

## 4. 終わったら

利用者に次を伝えてください。

- 掲示板の URL と、画面へのログインはサーバーの PC で `bun once.ts` を実行して出るリンクで行うこと（利用者自身が実行する）
- ふだんは作業フォルダで `cb`（続きは `cb --continue`）
- 画面の使い方は MANUAL.md
- token の入った `config.json` は人に渡さないこと
