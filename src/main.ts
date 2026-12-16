import { loadFeeds, loadWatchlist, settings } from "./config.ts";
import { collectAll } from "./collect.ts";
import { loadSeen, saveSeen, selectCandidates } from "./filter.ts";
import { severityAtLeast, triage } from "./triage.ts";
import { buildCard, postToTeams } from "./teams.ts";

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const feeds = await loadFeeds();
  const watchlist = await loadWatchlist();
  if (watchlist.length === 0) {
    console.warn("ウォッチリストが空です。mode: watchlist のフィードは全件スキップされます");
  }

  const { items, errors } = await collectAll(feeds);
  for (const e of errors) console.warn(`[${e.feedId}] 取得失敗: ${e.message}`);
  console.log(`取得: ${items.length}件（${feeds.length - errors.length}/${feeds.length} フィード）`);

  const seen = await loadSeen(settings.statePath);
  const firstRun = seen.size === 0;
  const candidates = selectCandidates(items, {
    seen,
    watchlist,
    lookbackHours: settings.lookbackHours,
  });
  console.log(`選別対象: ${candidates.length}件`);

  const triaged = candidates.length ? await triage(candidates, watchlist, settings.model) : [];
  const notify = triaged
    .filter((t) => severityAtLeast(t.triage.severity, settings.minSeverity))
    .slice(0, settings.maxNotify);
  // 公開リポジトリのログは誰でも読めるため、件数だけを出す（記事名や一致した技術名は出さない）
  console.log(`通知: ${notify.length}件（${settings.minSeverity} 以上）`);

  // 取得失敗が全フィードに及んだときだけ通知（一部の失敗はカードの末尾に載せる）
  const shouldPost = notify.length > 0 || (errors.length === feeds.length && feeds.length > 0);
  if (shouldPost) {
    const card = buildCard(notify, errors);
    const url = process.env.TEAMS_WEBHOOK_URL;
    if (dryRun || !url) {
      // 確認用にカードを出す。判定理由（ウォッチリストとの関係）を含むので、非公開リポジトリで実行すること
      console.log(dryRun ? "--dry-run のため送信しません" : "TEAMS_WEBHOOK_URL が未設定のため送信しません");
      console.log(JSON.stringify(card, null, 2));
    } else {
      await postToTeams(url, card);
      console.log("Teams に送信しました");
    }
  }

  if (!dryRun) {
    // 通知しなかったものも含め、選別済みの記事は既読にする
    for (const c of candidates) seen.add(c.id);
    // 初回は過去分を通知しすぎないよう、期間内の全記事を既読にしておく
    if (firstRun) for (const it of items) seen.add(it.id);
    await saveSeen(settings.statePath, seen);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
