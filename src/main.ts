import { loadFeeds, loadWatchlist, settings } from "./config.ts";
import { collectAll, fetchIncident } from "./collect.ts";
import { loadSeen, matchWatchlist, saveSeen, selectCandidates } from "./filter.ts";
import { SEVERITY_ORDER, fallbackTriage, hasClaudeCredentials, severityAtLeast, triage } from "./triage.ts";
import { buildInventory, promptTerms, type Inventory } from "./inventory.ts";
import { checkImpact, needsImpactCheck } from "./impact.ts";
import { buildIssue, createIssue } from "./github.ts";
import { buildCard, postToTeams } from "./teams.ts";
import { buildSlackMessage, postToSlack } from "./slack.ts";
import type { Item, TriagedItem } from "./types.ts";

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const feeds = await loadFeeds();
  const manual = await loadWatchlist();

  // リポジトリがチェックアウトされていれば、使っている技術を自動で棚卸しする
  let inventory: Inventory = new Map();
  if (settings.autoInventory && settings.repoRoot) {
    inventory = await buildInventory(settings.repoRoot);
    console.log(`棚卸し: ${inventory.size}語`);
  }
  const watchlist = [...new Set([...manual, ...inventory.keys()])];
  if (watchlist.length === 0) {
    console.warn("ウォッチリストが空です（watchlist 入力もリポジトリの棚卸し結果もありません）。mode: watchlist のフィードはスキップされます");
  }

  // 記事の URL が指定されたときは、その記事だけを確認する（既読の記録には触れない）
  const manual_ = Boolean(settings.incidentUrl);
  let items: Item[] = [];
  let errors: { feedId: string; message: string }[] = [];
  let candidates: Item[] = [];
  const seen = await loadSeen(settings.statePath);
  const firstRun = seen.size === 0;
  if (manual_) {
    const item = await fetchIncident(settings.incidentUrl);
    console.log(`指定された記事を確認します: ${item.title}`);
    items = candidates = [item];
  } else {
    ({ items, errors } = await collectAll(feeds));
    for (const e of errors) console.warn(`[${e.feedId}] 取得失敗: ${e.message}`);
    console.log(`取得: ${items.length}件（${feeds.length - errors.length}/${feeds.length} フィード）`);
    candidates = selectCandidates(items, { seen, watchlist, lookbackHours: settings.lookbackHours });
    console.log(`選別対象: ${candidates.length}件`);
  }

  const credentials = hasClaudeCredentials();
  let failed = false;

  // 1. 一次選別（Claude の呼び出しに失敗しても通知は止めない）
  let triageError = false;
  let triaged: TriagedItem[] = [];
  if (candidates.length) {
    try {
      triaged = await triage(candidates, promptTerms(watchlist), settings.model);
    } catch (e) {
      triageError = failed = true;
      console.error(`::error::Claude での選別に失敗したため、ウォッチリスト一致で代替します: ${(e as Error).message}`);
      triaged = fallbackTriage(candidates, watchlist);
    }
  }
  // Claude の返す matched は表記がぶれるので、ウォッチリストとの機械的な一致も足しておく
  for (const t of triaged) {
    t.triage.matched = [...new Set([...t.triage.matched.map((m) => m.toLowerCase()), ...matchWatchlist(t, watchlist)])];
  }

  // 重要度の高い順に並べてから上限で切る
  const notify = triaged
    .filter((t) => manual_ || severityAtLeast(t.triage.severity, settings.minSeverity))
    .sort((a, b) => SEVERITY_ORDER.indexOf(b.triage.severity) - SEVERITY_ORDER.indexOf(a.triage.severity))
    .slice(0, settings.maxNotify);
  console.log(`通知: ${notify.length}件（${settings.minSeverity} 以上）`);

  // 2. 影響確認（重要度が高く、リポジトリ由来の語に一致したもの）
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  // 手動指定の記事は、重要度にかかわらず、リポジトリに関係すれば影響確認する
  const toCheck = notify.filter(
    (t) => (manual_ || severityAtLeast(t.triage.severity, settings.impactMinSeverity)) && needsImpactCheck(t, inventory),
  );
  if (manual_ && toCheck.length === 0) {
    const t = notify[0];
    console.log(`このリポジトリで使っているサービスとの関係は見つかりませんでした（判定: ${t?.triage.severity ?? "-"}）。${t?.triage.relevance ?? ""}`);
  }
  if (toCheck.length) console.log(`影響確認: ${toCheck.length}件`);
  for (const t of toCheck) {
    try {
      t.impact = await checkImpact(t, settings.repoRoot, inventory, repo || "このリポジトリ", settings.impactModel, credentials && !triageError);
      if (t.impact.verdict !== "not_affected" && settings.createIssues && repo) {
        if (dryRun) {
          const issue = buildIssue(t);
          console.log(`--dry-run のため Issue は作りません。作成予定:\n# ${issue.title}\n${issue.body}\n`);
        } else {
          t.impact.issueUrl = await createIssue(repo, t);
        }
      }
    } catch (e) {
      failed = true;
      console.error(`::error::影響確認に失敗: ${(e as Error).message}`);
    }
  }

  // 3. 通知（全フィードの取得に失敗したときも知らせる）
  const shouldPost = notify.length > 0 || (errors.length === feeds.length && feeds.length > 0);
  if (shouldPost) {
    const targets: [string, string | undefined, () => unknown, (u: string, p: unknown) => Promise<void>][] = [
      ["Teams", process.env.TEAMS_WEBHOOK_URL, () => buildCard(notify, errors, triageError, settings.label), postToTeams],
      ["Slack", process.env.SLACK_WEBHOOK_URL, () => buildSlackMessage(notify, settings.label, errors, triageError), postToSlack],
    ];
    const configured = targets.filter(([, url]) => url);
    if (dryRun || configured.length === 0) {
      // 確認用に出す。判定理由（使っている技術との関係）を含むので、非公開リポジトリで実行すること
      console.log(dryRun ? "--dry-run のため送信しません" : "通知先（Teams / Slack）が未設定のため送信しません");
      const [name, , build] = configured[0] ?? targets[0];
      console.log(`${name} 向けの内容:`);
      console.log(JSON.stringify(build(), null, 2));
    } else {
      for (const [name, url, build, post] of configured) {
        try {
          await post(url!, build());
          console.log(`${name} に送信しました`);
        } catch (e) {
          failed = true;
          console.error(`::error::${(e as Error).message}`);
        }
      }
    }
  }

  if (!dryRun && !manual_) {
    // 通知しなかったものも含め、選別済みの記事は既読にする
    for (const c of candidates) seen.add(c.id);
    // 初回は過去分を通知しすぎないよう、期間内の全記事を既読にしておく
    if (firstRun) for (const it of items) seen.add(it.id);
    await saveSeen(settings.statePath, seen);
  }

  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
