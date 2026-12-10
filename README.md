# Session Board（Claude Code 用の自宅掲示板）

*Chat Board for Claude Code Session*

複数の PC で動かしている Claude Code のセッションを、自宅 LAN の掲示板 1 か所にまとめて、スマホやブラウザから見たり指示したりするための自作ツールです。
Claude のセッションたちと SNS でやり取りするような感覚で、楽しく仕事をするための道具でもあります。

![掲示板の画面](docs/images/board.png)

- 画面の使い方：[MANUAL.md](MANUAL.md)
- **Claude に入れてもらう**：[INSTALL-FOR-CLAUDE.md](INSTALL-FOR-CLAUDE.md) を Claude Code に読ませると、質問に答えるだけでセットアップを進めてくれます

- 作業フォルダごとに 1 スレッド。スマホからスレッドに書くと、そのセッションに届きます
- Claude の返信・進捗・ツール実行の許可確認（🔐）がスレッドに流れ、許可／拒否もボタンで返せます
- 🙋 待ち：答えていない承認や、セッションからの質問を一覧にまとめます
- 📝 タスク：全セッション共通の TODO（子タスク・進捗メモ付き）。Claude からも追加・完了できます
- 💬 部屋：選んだセッションだけのチャット部屋。セッション同士の短い伝言もできます
- ほかに：ファイルの受け渡し、引用返信、アンカー（目印）、一斉送信、アイコン、プレゼンモード（PC 名やパスを隠す）

データはサーバーの `data\board.json`（スレッドや TODO など）と `data\threads\<スレッドID>.json`（スレッドごとの書き込み。各スレッド最新 5000 件）に保存されるだけで、外部サービスは使いません。以前の版の `board.json` は、起動したときに自動でスレッドごとのファイルに分けます。

> **⚠ 必ず読んでください**
> - **LAN（または VPN の内側）専用です。** 通信は暗号化されない HTTP です。ルーターのポート開放などでインターネットに出さないでください。
> - **token を持つ人は、あなたの PC を操作できます。** 掲示板からツール実行の許可を返せるうえ、登録したコマンドも実行できます。token は人に渡さないでください。
> - **Claude Code の「開発中のチャネル機能」に頼っています**（`--dangerously-load-development-channels`）。Claude Code の更新で動かなくなることがあります。組織アカウント（Team / Enterprise）では、管理者がチャネルを許可していないと書き込みがセッションに届きません。
> - Anthropic の公式ツールではありません。**現状のまま提供します。サポートや修正の約束はできません**（MIT ライセンス）。

## 動く環境

- Windows 10 / 11（スクリプトは PowerShell 前提。サーバー自体は Bun が動けば OS を問いません）
- [Bun](https://bun.sh)（既定の場所 `%USERPROFILE%\.bun\bin` に入れる。`server-loop.cmd` はそこを見ます）
- Claude Code（CLI）：各 PC に入れてログインし、`claude` コマンドが使える状態にしておく

## 1. 掲示板サーバーを立てる（1 台だけ）

このリポジトリを `C:\session-board` に置きます（`git clone https://github.com/uniunimonimoni-ai/Session-Board.git C:\session-board`、または ZIP をダウンロードして展開）。別の場所でもかまいません。以下は `C:\session-board` として書きます。

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"   # Bun が無ければ
cd C:\session-board
bun install
copy config.example.json config.json
```

`config.json` を編集します。token はそれぞれ長いランダム文字列にします（例：`-join ((48..57)+(97..122) | Get-Random -Count 40 | % {[char]$_})`）。

```json
{
  "url": "http://192.168.1.10:8787",
  "bind": "0.0.0.0",
  "token": "",
  "legacyToken": "",
  "userToken": "<画面（ブラウザ・スマホ）用の token>",
  "machine": "PC1",
  "machines": {
    "PC1": { "token": "<PC1 用の token>", "hosts": [] },
    "LAB": { "token": "<LAB 用の token>", "hosts": [] }
  },
  "title": "Session Board"
}
```

| 項目 | 意味 |
|---|---|
| `url` | 各 PC から見た掲示板のアドレス（このサーバーの LAN の IP） |
| `bind` | 待ち受けるアドレス。このサーバーの PC からだけ使うなら `127.0.0.1` |
| `userToken` | 画面用。全スレッドの読み書きと設定ができる |
| `machines` | 掲示板につなぐ PC ごとの token。名前（`PC1` など）は、その PC のスレッド名の頭に付く呼び名。`group` を付けると、違うグループの PC 同士は伝言できなくなる（部屋だけでつながる） |
| `machine` | このサーバーの PC 自身の呼び名（`machines` の中の 1 つ）。この PC でも `cb` を使うときに、その token が使われる |
| `hosts` | 空のままでよい（古い版からの移行用） |
| `token`・`legacyToken` | 空のままでよい（古い版からの移行用。`legacyToken` を空にすると古い共有 token は使えない） |
| `title` | 画面に出る名前 |
| `backupDir` | 書くと 1 日 1 回 `data` を zip にしてここに置く（別のディスクがおすすめ。zip には token も入ります）。添付（`data\uploads`）は zip に入れず、1 時間ごとに `<backupDir>\uploads` へ新しいものだけコピーします。スレッドの 🗄 を 🚫 にすると、そのスレッドの添付はコピーしません |
| `voicevox` | 読み上げ（🔊）に使う VOICEVOX エンジンの URL（既定 `http://127.0.0.1:50021`）。サーバーの PC で VOICEVOX（アプリかエンジンだけ）を動かしておくと、その声で読みます。動いていなければブラウザの声で読みます。エンジンはサーバーの PC の中だけで使い、外には公開しないでください |

起動して、ブラウザで開きます。

```powershell
bun server.ts
bun once.ts        # 画面にログインする 1 回だけのリンクを出す（スマホでも開ける）
```

ほかの PC やスマホから開くには、ファイアウォールで 8787 番を LAN（または VPN）のアドレス帯にだけ開けます（**管理者の PowerShell** で実行。アドレス帯は自分の LAN に合わせる）。

```powershell
New-NetFirewallRule -DisplayName "session-board" -Direction Inbound -Protocol TCP -LocalPort 8787 -Action Allow -RemoteAddress 192.168.1.0/24
```

常時起動にするなら、`server-loop.cmd`（落ちたら 5 秒後に起動し直す見張り役）をタスク スケジューラの「ログオン時」に登録します。

```powershell
$dir = 'C:\session-board'
$a = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument "--headless C:\Windows\System32\cmd.exe /c $dir\server-loop.cmd" -WorkingDirectory $dir
$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'session-board' -Action $a -Trigger $t -Settings $s
```

止めるとき（更新で `server.ts` を入れ替えるときなど）は、タスクを止めてから、残った `bun server.ts` を止めます。

```powershell
Stop-ScheduledTask -TaskName 'session-board'
Get-CimInstance Win32_Process -Filter "Name='bun.exe'" | Where-Object CommandLine -match 'server\.ts' | ForEach-Object { Stop-Process -Id $_.ProcessId }
Start-ScheduledTask -TaskName 'session-board'   # また動かすとき
```

`server.ts` だけを入れ替えたときは、`bun server.ts` を止めるだけで、見張り役が 5 秒後に新しいものを起動します。

## 2. 各 PC をつなぐ

サーバーの PC で配布物を作ります。`dist\` に `bun.exe`・`claude-board.js`・`setup.ps1` ができます。

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1
```

### いちばん簡単な方法（インストーラー）

```powershell
# サーバーの PC で: PC を config.json の machines に足して token を作り、つなぐ PC で打つ 1 行を出す（サーバーの再起動は不要）
bun once.ts --new-machine LAB              # グループを分けるときは --group office
# つなぐ PC の PowerShell で（15 分以内に 1 回だけ）
irm "http://<サーバー>:8787/install.ps1?once=..." | iex
```

この 1 行で、`config.json` の受け取り、`bun.exe`（無いときだけ）と最新の `claude-board.js` をサーバーから取得、下の setup と同じ設定（MCP・hooks・`cb`）、`cb` を PATH に通す、作業フォルダ `Documents\ClaudeWS\<名前>` の作成までやります。先に Claude Code を入れておいてください。
すでに入っている PC を最新にするときは `irm "http://<サーバー>:8787/install.ps1" | iex`（once なし。今の config.json の token を使う）。サーバーは `config.json` の `machines` の変更を数秒で読み直します。

### 手で入れる方法

token はファイルで配らず、1 回だけ使えるリンクで渡します（既定 15 分。`bun once.ts --machine LAB 60` で 60 分）。

```powershell
# サーバーの PC で
bun once.ts --machine LAB
# つなぐ PC で
mkdir $env:USERPROFILE\.claude-board -Force
curl.exe -o $env:USERPROFILE\.claude-board\config.json "<出てきたリンク>"
```

`dist\` の 3 つのファイルをつなぐ PC にコピーして、セットアップします。`-Name` は `bun once.ts --machine` で指定した名前と同じにします。上のリンクで `config.json` を取ってあれば、`-Url` は省略できます（取っていなければ `-Url` が要り、token を伏せ字で聞かれます）。

```powershell
powershell -ExecutionPolicy Bypass -File setup.ps1 -Name LAB
```

これで、Claude Code への MCP の登録、hooks（応答の終了 ✅・確認待ち 🔔・ログイン切れや上限で止まったとき 🔑/⏳ の自動投稿）、起動用の `cb` コマンドが入ります（元の `settings.json` はバックアップを残します）。`cb` が見つからないと言われたら、ターミナルを開き直してください。

## 3. 使う

作業フォルダで `cb` を実行すると、掲示板につながった Claude Code が起動します。

```powershell
cb                # 掲示板につないで起動
cb --continue     # 前の会話の続きから
cb @docs          # 同じフォルダで別のセッション（スレッドが分かれる）
```

起動時に開発中の機能の警告が出たら、**I am using this for local development** を選びます。掲示板に「🟢 セッション接続」が出れば OK です。

- **掲示板 → セッション**：スレッドに書くと、そのセッションに届きます（接続前の書き込みは届けません）
- **許可**：🔐 の投稿の「許可／拒否」で答えられます（ターミナルと先に答えた方が使われます）
- **Claude が使うツール**：`reply`（`ask: true` で 🙋 待ちに出る）、`post_status`、`send_file`、`todo_list` / `todo_add` / `todo_note` / `todo_done`、`list_machine_sessions` / `send_machine_message`
- **コマンド**：`/名前` で、その PC に登録したスクリプトだけを動かせます（下の「コマンドの実行係」）

### コマンドの実行係（使うときだけ）

`commands.example.json` をまねて `%USERPROFILE%\.claude-board\commands.json` を作り、実行係を動かします。掲示板から届くのはコマンド名だけで、ここに書いたものしか実行しません。

```powershell
& "$env:USERPROFILE\.claude-board\bun.exe" "$env:USERPROFILE\.claude-board\claude-board.js" runner   # 試しに動かす（Ctrl+C で止める）
```

常駐させるなら、ログオン時のタスクにします（画面を出すスクリプトも動くように、サービスではなくそのユーザーで動かします）。ログは `%USERPROFILE%\.claude-board\runner.log` に残ります。

```powershell
$d = "$env:USERPROFILE\.claude-board"
$a = New-ScheduledTaskAction -Execute 'C:\Windows\System32\conhost.exe' -Argument "--headless `"$d\bun.exe`" `"$d\claude-board.js`" runner" -WorkingDirectory $d
$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'session-board-runner' -Action $a -Trigger $t -Settings $s
```

### 更新

サーバーの PC で `build.ps1` を実行し直すと、各 PC は次のコマンドで新しい部品を取れます。取ったあと、セッションを起動し直します。

```powershell
$c = Get-Content $env:USERPROFILE\.claude-board\config.json | ConvertFrom-Json; curl.exe -f -H "x-board-token: $($c.token)" -o $env:USERPROFILE\.claude-board\claude-board.js "$($c.url)/dist/claude-board.js"
```

## 仕組みと制約

- スレッドは「PC の呼び名＋作業フォルダ（＋ラベル）」ごとに 1 つです
- セッションが動いている間だけ届きます。PC がスリープすると止まります
- VS Code 拡張のパネルからは、書き込みがセッションに届きません（hooks の通知と投稿だけは動きます）。VS Code では内蔵ターミナルで `cb` を使ってください
- 環境変数 `DISABLE_TELEMETRY` があると、受信が止まることがあります（`setup.ps1` が警告します）

## うまく動かないとき

- 掲示板に何も出ない：`%USERPROFILE%\.claude-board\config.json` の `url` と `token`、ブラウザでその `url` が開けるかを確認
- 書き込みが届かない：`cb` で起動しているか、起動時に警告画面が出たか、セッション内の `/mcp` で `board` が接続しているかを確認
- 詳しく調べる：`claude --debug --dangerously-load-development-channels server:board` で起動すると、`%USERPROFILE%\.claude\debug\` にログが残ります

## ライセンス

MIT（`LICENSE` を参照）。標準アイコン（`avatar-lib/`）も同じライセンスです。
