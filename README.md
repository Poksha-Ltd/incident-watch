# incident-watch

セキュリティ事故・サプライチェーン攻撃・SaaS の障害を早めに知り、自分のリポジトリに関係あるかを確かめるための仕組みです。

- **Incident Watch（GitHub Action）**: 国内外のセキュリティニュース、GitHub Advisory、利用中サービスのステータスページを定期的に取得し、Claude で重要度を選別して Microsoft Teams に通知します。
- **incident-impact-check（Claude Code プラグイン）**: インシデントの URL を渡すと、手元のリポジトリの依存関係・CI・IaC・SaaS 利用を調べ、影響の有無を根拠付きで報告します。

> English: A GitHub Action that watches security / supply-chain / SaaS status feeds, triages new items with Claude against your private watchlist, and posts them to Microsoft Teams — plus a Claude Code plugin that checks whether a given incident affects your repositories.

## 仕組み

```
フィード ──取得──▶ 既読・期間・ウォッチリストで絞り込み ──▶ Claude で重要度を判定 ──▶ Teams
                                                                                 │
                                 気になるものは Claude Code で incident-impact-check ◀┘
```

- フィードごとに `mode: all`（全件を判定）か `mode: watchlist`（ウォッチリストの語を含むものだけ判定）を選べます。同梱のフィード一覧は [feeds.yaml](feeds.yaml) です。
- 既読の記事は Actions のキャッシュに保存し、同じ記事を二度通知しません。初回の実行は既読にするだけで、通知は2回目以降からです。
- Claude API キーがない場合は、ウォッチリストとの一致だけで判定します。

## 使い方（GitHub Action）

**このリポジトリを fork せず、自分の非公開リポジトリから Action として呼び出してください。** 公開リポジトリの Actions のログは誰でも読めるため、通知の内容から使っている技術が推測されてしまいます。作者自身も、非公開リポジトリからこの Action を呼んで運用しています。

### 1. Teams 側: Workflows で Webhook を作る

Office 365 コネクタの Incoming Webhook は廃止されたため、Teams の **Workflows** を使います。

1. 通知したいチャネルの「…」→「ワークフロー」を開く
2. 「Webhook」で検索し、Webhook を受け取ってチャネルに投稿するテンプレート（英語表示では "Post to a channel when a webhook request is received"、表示名は環境により異なります）を選ぶ
3. 投稿先のチームとチャネルを選んで保存し、表示された URL を控える

Workflows の投稿は作成したユーザーに紐づき、Flow bot の名前で表示されます。退職などで消えないアカウントで作ってください。

### 2. 非公開リポジトリを作り、Secret を設定する

Settings → Secrets and variables → Actions → Secrets に次を登録します。

| 名前 | 内容 |
|---|---|
| `TEAMS_WEBHOOK_URL` | 手順1で控えた URL（知っている人は誰でも投稿できるので必ず Secret に） |
| `ANTHROPIC_API_KEY` | Claude API のキー |
| `WATCHLIST` | 使っている技術をカンマ区切りの1行で（例: `terraform, vercel, supabase, next.js`）。Variable ではなく Secret に入れるとログで伏せ字になります |

### 3. ワークフローを置く

`.github/workflows/incident-watch.yml`:

```yaml
name: incident-watch

on:
  schedule:
    - cron: "17 */3 * * *"   # 3時間ごと
  workflow_dispatch:
    inputs:
      dry_run:
        description: Teams に送らずログに出すだけ
        type: boolean
        default: false

permissions:
  contents: read

concurrency:
  group: incident-watch

jobs:
  watch:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: Poksha-Ltd/incident-watch@main
        with:
          teams-webhook-url: ${{ secrets.TEAMS_WEBHOOK_URL }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          watchlist: ${{ secrets.WATCHLIST }}
          dry-run: ${{ inputs.dry_run || false }}
```

まず Actions タブから `dry_run` にチェックを入れて手動実行し、ログに出るカードの内容を確認してください。

### 入力

| 入力 | 既定値 | 内容 |
|---|---|---|
| `teams-webhook-url` | | 空ならカードをログに出すだけ |
| `anthropic-api-key` | | 空ならウォッチリスト一致だけで判定 |
| `watchlist` | | 使っている技術（カンマ区切り） |
| `min-severity` | `medium` | 通知する最低重要度（`critical` / `high` / `medium` / `low`） |
| `model` | `claude-haiku-5-5` | 選別に使うモデル |
| `lookback-hours` | `48` | これより古い記事は無視 |
| `feeds-file` | 同梱の一覧 | 独自の feeds.yaml のパス（使う場合は先に `actions/checkout`） |
| `dry-run` | `false` | 送信せずログに出し、既読にもしない |

## ローカルで試す

```bash
npm ci
cp watchlist.example.txt watchlist.txt   # 編集する
npm run check-feeds                      # フィードが取得できるか確認
npm run watch:dry                        # 送信せずに結果を表示
```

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

1回の実行で Claude に渡すのは新着の記事だけなので、通常は1日数十件程度です。Actions は1回1分程度です。

## ライセンス

MIT © Poksha
