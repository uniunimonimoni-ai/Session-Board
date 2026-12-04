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
5. `<repo>` で `bun install` を実行する

## 2. 掲示板サーバーの PC の場合

1. **IP とアドレス帯を調べる**：`Get-NetIPAddress -AddressFamily IPv4` から LAN の IP（例：`192.168.1.10`）とアドレス帯（例：`192.168.1.0/24`）を選び、利用者に確認する
2. **config.json を作る**：`config.example.json` を元に `<repo>\config.json` を作る
   - `url`：`http://<この PC の IP>:8787`
   - `userToken`、`machines.<名前>.token`：それぞれ別の長いランダム文字列。たとえば `bun -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` の出力を、**表示せずに**ファイルへ書き込むスクリプトで作る
   - `machines`：この PC の呼び名と、つなぐ予定の PC の呼び名を入れる（あとから足せる）。例の `PC1` / `LAB` は消して置き換える
   - `machine`：この PC の呼び名
   - `title`：画面に出る名前（既定のままでよい）
   - `token`・`legacyToken` は空、`hosts` は `[]` のまま
3. **起動して確かめる**：`bun server.ts` をバックグラウンドで起動し、`Invoke-WebRequest http://127.0.0.1:8787/api/me` が 401（token なし）になることを確認する
4. **ファイアウォール**（確認を取ってから。管理者の PowerShell が要る）：
   `New-NetFirewallRule -DisplayName "session-board" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -RemoteAddress <アドレス帯>`
   - あなたのシェルが管理者でなければ、このコマンドを利用者に渡して実行してもらう
5. **常時起動**（確認を取ってから）：README の「常時起動にするなら」のとおり、`server-loop.cmd` をログオン時のタスクに登録する。登録したら、手で起動した `bun server.ts` は止める
6. **画面にログインする**：`bun once.ts` で 1 回だけのリンクを出し、利用者にブラウザやスマホで開いてもらう（リンクは 15 分で切れる）
7. **配布物を作る**：`powershell -ExecutionPolicy Bypass -File build.ps1`
8. **この PC もつなぐ**：この PC でも Claude Code を使うなら、続けて「3. サーバーにつなぐ PC の場合」を行う（1 回だけのリンクは `bun once.ts --machine <この PC の呼び名>`）

### つなぐ PC をあとから増やすとき

1. `<repo>\config.json` の `machines` に新しい呼び名と token を足す（token は表示しない）
2. サーバーを再起動する（`bun server.ts` のプロセスを止めると、見張り役が 5 秒後に起動し直す）
3. `bun once.ts --machine <新しい呼び名> 60` でリンクを出し、そのリンクを利用者に伝える（リンクには token が入るので、利用者自身が新しい PC へ渡す）

## 3. サーバーにつなぐ PC の場合

1. **設定を受け取る**：サーバーの PC で `bun once.ts --machine <この PC の呼び名> 60` を実行してもらい、出たリンクを利用者から受け取る。リンクは 1 回しか使えない
   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude-board" | Out-Null
   curl.exe -f -o "$env:USERPROFILE\.claude-board\config.json" "<リンク>"
   ```
   ファイルの中身は表示しない。`url` と `name` だけ確かめるなら `(Get-Content ... | ConvertFrom-Json).url` のように token 以外を読む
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

- 掲示板の URL と、画面へのログインは `bun once.ts`（サーバーの PC）で出すリンクで行うこと
- ふだんは作業フォルダで `cb`（続きは `cb --continue`）
- 画面の使い方は MANUAL.md
- token の入った `config.json` は人に渡さないこと
