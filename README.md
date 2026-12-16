# incident-watch

**Dependabot が拾えないセキュリティ事故**を早く知り、自分のリポジトリに影響があるかを自動で確かめる GitHub Action です。

Dependabot は、依存パッケージに CVE や GitHub Advisory が出てから知らせてくれます。一方で、次のような事故は依存関係に現れないため、Dependabot には出てきません。

- **SaaS・クラウドへの不正アクセス**: 例）HCP Terraform への不正アクセス。HCP Terraform に預けているクラウドの認証情報が漏れたかもしれない
- **CI・配布元の侵害（初動）**: 例）ベンダーの CI が侵害され、署名鍵が漏れた疑いがある。CVE が出るのは数日後か、出ないこともある
- **GitHub Actions の乗っ取り**: 例）よく使われる外部 Action のタグが書き換えられた
- **利用中サービスの障害**

incident-watch は、ベンダーの発表・ステータスページ・国内外のセキュリティニュースを見張ります。リポジトリから**使っている SaaS・クラウド・CI と、どこに認証情報を預けているか**を自動で棚卸しして、関係する事故だけを知らせます。影響がありそうなものは、該当ファイルを根拠に「どの認証情報をローテーションすべきか」まで書いた Issue を作ります。

**Dependabot は引き続き使ってください。** incident-watch は Dependabot の代わりではなく、その外側を埋めるものです。

| | Dependabot | incident-watch |
|---|---|---|
| 対象 | 依存パッケージの既知の脆弱性 | SaaS・クラウド・CI の侵害、サプライチェーン攻撃の初動、障害 |
| 情報源 | GitHub Advisory Database | ベンダーの発表、ステータスページ、JPCERT/CC、セキュリティニュース |
| タイミング | CVE / GHSA が出てから | ニュースが出た時点 |
| 出力 | 修正版への更新 PR | 影響の判定と、認証情報のローテーションなどの対応手順（Issue） |

あわせて、インシデントの URL を渡すと手元で同じ調査をする **Claude Code プラグイン**（incident-impact-check）も同梱しています。

> English: Dependabot covers known vulnerabilities in your dependencies. incident-watch covers what it can't see: SaaS and cloud breaches, CI and release-pipeline compromises before a CVE exists, hijacked GitHub Actions, and outages. It inventories which services your repository uses and where it hands them credentials, triages security news with Claude, opens issues with concrete steps (such as which tokens to rotate), and notifies Slack or Teams.

## 仕組み

```
フィード ─▶ 新着を絞り込み ─▶ Claude で重要度を判定 ─▶ Slack / Teams に通知
                ▲                        │
   リポジトリの棚卸し（自動）           重要度が高く、リポジトリに関係するもの
                                         ▼
                               該当ファイルと行を根拠に影響を判定 ─▶ GitHub Issue
```

棚卸しで見るもの:

| 見る場所 | 分かること |
|---|---|
| SDK（`package.json`、`pyproject.toml`、`requirements.txt`） | 使っている SaaS（`@supabase/*` → Supabase、`boto3` → AWS など） |
| Terraform の provider と `cloud {}` ブロック | 管理しているクラウド、HCP Terraform の利用 |
| `.github/workflows` の `uses:` と `secrets.*` | 依存している外部 Action、CI に渡している認証情報 |
| `.env.example` の変数名 | アプリに渡している認証情報 |
| ソース中のドメイン・接続文字列 | コードから直接呼んでいるサービス（Logic Apps、Slack Webhook、MySQL など） |
| デプロイ設定（`vercel.json`、`wrangler.toml` など）、Dockerfile | デプロイ先、ベースイメージ |

## 導入（監視したいリポジトリに入れる）

### 1. ワークフローを置く

`.github/workflows/incident-watch.yml`:

```yaml
name: incident-watch

on:
  schedule:
    - cron: "17 */3 * * *"   # 3時間ごと
  workflow_dispatch:
    inputs:
      dry_run:
        description: 通知・Issue 作成をせず、ログに出すだけ
        type: boolean
        default: false
      incident_url:
        description: 気になる事故の記事 URL（指定すると、その記事だけをこのリポジトリと照らし合わせる）
        type: string
        default: ""

permissions:
  contents: read
  issues: write      # 影響ありのとき Issue を作る

concurrency:
  group: incident-watch

jobs:
  watch:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7   # 棚卸しと影響確認のため
        with:
          persist-credentials: false
      - uses: Poksha-Ltd/incident-watch@v1   # 本番ではコミット SHA で固定してください
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
          slack-webhook-url: ${{ secrets.INCIDENT_WATCH_SLACK_WEBHOOK_URL }}
          incident-url: ${{ inputs.incident_url || '' }}
          dry-run: ${{ inputs.dry_run || false }}
```

### 2. Secret を設定する

| 名前 | 内容 |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API のキー（下の Workload Identity Federation を使う場合は不要） |
| `INCIDENT_WATCH_SLACK_WEBHOOK_URL` | Slack の Incoming Webhook URL（通知したいチャネル用に作成） |

Teams に送る場合は `teams-webhook-url` に Teams Workflows の Webhook URL を渡します（下記）。Slack と Teams は同時に使えます。

### 3. 試運転する

Actions タブから `dry_run` にチェックを入れて手動実行すると、通知の内容と、作成される予定の Issue がログに出ます。**ログには使っている技術と記事の関係が出るため、非公開リポジトリで実行してください。**

初回の実行では、直近48時間分の記事が対象になります。2回目以降は新着だけです。

### 気になる事故を指定して確認する

ニュースで事故を知ったときは、手動実行の `incident_url` に記事の URL（ベンダーの発表、ステータスページ、ニュース記事など）を入れて実行してください。その記事だけを取得してこのリポジトリと照らし合わせ、関係があれば影響を判定して Issue を作ります（`dry_run` を外した場合）。

## 外部に送るデータ

| 送り先 | 内容 |
|---|---|
| Claude API | 記事のタイトルと抜粋、ウォッチ語（棚卸ししたサービス名）、影響確認の対象になったファイルのパスと該当行（最大でファイル8件×4行。URL の署名やトークンらしき値は伏せてから送ります） |
| Slack / Teams | 通知の内容（記事、要約、影響確認の結果、Issue へのリンク） |
| 各フィード | 通常の HTTP リクエストのみ（リポジトリの情報は送りません） |

ソースコード全体や Secret の値を外部に送ることはありません。

## 入力

| 入力 | 既定値 | 内容 |
|---|---|---|
| `anthropic-api-key` | | Claude API のキー |
| `anthropic-federation-rule-id` ほか3項目 | | Workload Identity Federation の設定（API キーの代わり） |
| `slack-webhook-url` | | Slack の Incoming Webhook URL |
| `teams-webhook-url` | | Teams Workflows の Webhook URL |
| `auto-inventory` | `true` | チェックアウトしたリポジトリを棚卸しして監視対象にする |
| `watchlist` | | 棚卸しに加えて監視したい語（カンマ区切り）。非公開リポジトリなら Variable で構いません。公開リポジトリから呼ぶ場合は、ログに残らないよう Secret から渡してください |
| `min-severity` | `medium` | 通知する最低重要度（`critical` / `high` / `medium` / `low`） |
| `impact-min-severity` | `high` | この重要度以上でリポジトリに関係するものを影響確認する |
| `create-issues` | `true` | 影響あり・要確認のとき Issue を作る（`issues: write` が必要） |
| `model` | `claude-haiku-5-5` | 一次選別に使うモデル |
| `impact-model` | `claude-sonnet-5-5` | 影響確認に使うモデル |
| `label` | リポジトリ名 | 通知の見出しに出す名前 |
| `lookback-hours` | `48` | これより古い記事は無視 |
| `feeds-file` | 同梱の一覧 | 独自の feeds.yaml のパス |
| `incident-url` | | 指定した記事だけをリポジトリと照らし合わせる（フィードは収集しない） |
| `dry-run` | `false` | 通知も Issue 作成もせず、ログに出すだけ。既読にもしない |

## 認証の選択肢

### Claude API: Workload Identity Federation（API キーを置かない方法）

API キーの代わりに、GitHub Actions の OIDC トークンを短期の Anthropic トークンに交換できます。長期の鍵がリポジトリに残りません。

Claude Console の Settings → Workload identity →「ワークロードを接続」で **GitHub Actions** を選び、ウィザードに沿って作成します。

| 項目 | 値 |
|---|---|
| 発行者 URL | `https://token.actions.githubusercontent.com`（discovery） |
| GitHub 組織 / リポジトリ | このワークフローを置くリポジトリ |
| ブランチ / ref | `refs/heads/main` |
| 許可されたイベント | すべてのイベント（定期実行と手動実行を通すため。リポジトリと ref で絞っているので fork の PR は対象外） |
| サービスアカウント | この用途専用に1つ |

ワークフローに `id-token: write` を足し、作成された ID を渡します。

```yaml
permissions:
  contents: read
  issues: write
  id-token: write
# ...
      - uses: Poksha-Ltd/incident-watch@v1
        with:
          anthropic-federation-rule-id: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}
          anthropic-organization-id: ${{ vars.ANTHROPIC_ORGANIZATION_ID }}
          anthropic-service-account-id: ${{ vars.ANTHROPIC_SERVICE_ACCOUNT_ID }}
          anthropic-workspace-id: ${{ vars.ANTHROPIC_WORKSPACE_ID }}
```

### Teams: Workflows で Webhook を作る

Office 365 コネクタの Incoming Webhook は廃止されたため、Teams の **Workflows** を使います。

1. 通知したいチャネルの「…」→「ワークフロー」を開く
2. 「Webhook」で検索し、Webhook を受け取ってチャネルに投稿するテンプレート（英語表示では "Post to a channel when a webhook request is received"）を選ぶ
3. 投稿先を選んで保存し、表示された URL を Secret に入れて `teams-webhook-url` に渡す

Workflows の投稿は作成したユーザーに紐づくので、退職などで消えないアカウントで作ってください。

## このリポジトリを fork しないでください

公開リポジトリの Actions のログは誰でも読めます。fork せず、監視したい非公開リポジトリから Action として呼び出してください。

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
