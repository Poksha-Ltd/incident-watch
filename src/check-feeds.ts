// feeds.yaml の各フィードが取得・解析できるかを確認する
import { loadFeeds } from "./config.ts";
import { collectAll } from "./collect.ts";

const feeds = await loadFeeds();
let failed = 0;
for (const feed of feeds) {
  const { items, errors } = await collectAll([feed]);
  if (errors.length) {
    failed++;
    console.log(`NG  ${feed.id}: ${errors[0].message}`);
  } else {
    const latest = items[0];
    console.log(`OK  ${feed.id}: ${items.length}件 / 最新: ${latest?.title ?? "(なし)"}`);
  }
}
process.exit(failed ? 1 : 0);
