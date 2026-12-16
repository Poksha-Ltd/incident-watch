# incident-watch

セキュリティ事故・サプライチェーン攻撃・SaaS の障害を早めに知り、自分のリポジトリに関係あるかを確かめるための仕組みです。

- **incident-watch（GitHub Actions）**: 国内外のセキュリティニュース、GitHub Advisory、利用中サービスのステータスページを3時間ごとに取得し、Claude で重要度を選別して Microsoft Teams に通知します。
- **incident-impact-check（Claude Code プラグイン）**: インシデントの URL を渡すと、手元のリポジトリの依存関係・CI・IaC・SaaS 利用を調べ、影響の有無を根拠付きで報告します。

> English: A GitHub Actions job that watches security / supply-chain / SaaS status feeds, triages new items with Claude against your private watchlist, and posts them to Microsoft Teams — plus a Claude Code plugin that checks whether a given incident affects your repositories.

## 仕組み

```
feeds.yaml のフィード ──取得──▶ 既読・期間・ウォッチリストで絞り込み ──▶ Claude で重要度を判定 ──▶ Teams
                                                                                         │
                                         気になるものは Claude Code で /incident-impact-check ◀┘
```

- フィードごとに `mode: all`（全件を判定）か `mode: watchlist`（ウォッチリストの語を含むものだけ判定）を選べます。
- 既読の記事は GitHub Actions のキャッシュに保存し、同じ記事を二度通知しません。初回実行時は過去分を既読にするだけで、通知は2回目以降からです。
- `ANTHROPIC_API_KEY` がない場合は、ウォッチリストとの一致だけで判定します。

## セットアップ

### 1. Teams 側: Workflows で Webhook を作る

Office 365 コネクタの Incoming Webhook は廃止されたため、Teams の **Workflows** を使います。

1. 通知したいチャネルの「…」→「ワークフロー」を開く
2. 「Webhook」で検索し、Webhook を受け取ってチャネルに投稿するテンプレート（英語表示では "Post to a channel when a webhook request is received"、表示名は環境により異なります）を選ぶ
3. 投稿先のチームとチャネルを選んで保存し、表示された URL を控える

Workflows の投稿は作成したユーザーに紐づき、Flow bot の名前で表示されます。

### 2. GitHub 側: Secrets と Variables

リポジトリの Settings → Secrets and variables → Actions で設定します。

| 種類 | 名前 | 内容 |
|---|---|---|
| Secret | `TEAMS_WEBHOOK_URL` | 手順1で控えた URL |
| Secret | `ANTHROPIC_API_KEY` | Claude API のキー（選別に使用） |
| Variable | `WATCHLIST` | 使っている技術（改行またはカンマ区切り）。例は `watchlist.example.txt` |
| Variable | `MIN_SEVERITY` | 通知する最低重要度。`critical` / `high` / `medium`（既定）/ `low` |

**ウォッチリストはリポジトリに置かず Variable に入れてください。** 使っている技術スタックの一覧は、攻撃者にとって手がかりになるためです。

### 3. 動作確認

Actions タブから `incident-watch` を手動実行（`dry_run` にチェック）すると、Teams に送らずログにカードの内容だけ出ます。

ローカルで試す場合:

```bash
npm ci
cp watchlist.example.txt watchlist.txt   # 編集する
npm run check-feeds                      # フィードが取得できるか確認
npm run watch:dry                        # 送信せずに結果を表示
```

## フィードの追加

`feeds.yaml` に追記して `npm run check-feeds` で確認します。Statuspage 系のサービスは多くの場合 `https://<status-domain>/history.rss` で取得できます。

## Claude Code プラグイン

```bash
claude plugin marketplace add Poksha-Ltd/incident-watch
claude plugin install incident-impact-check@poksha-security
```

Claude Code のセッションで次のように使います。

```
/incident-impact-check:incident-impact-check https://status.hashicorp.com/incidents/01M9DS6RZCX399J3JDHHHVJ65W
```

調査と報告までを行い、トークンのローテーションや依存の固定などの変更は、確認を取ってから実施します。

## 費用の目安

選別には既定で `claude-haiku-5-5` を使います（`TRIAGE_MODEL` で変更可）。1回の実行で選別するのは新着の記事だけなので、通常は1日数十件程度です。

## ライセンス

MIT © Poksha
