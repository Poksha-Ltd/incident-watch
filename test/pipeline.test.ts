import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFeed, parseGithubAdvisories } from "../src/collect.ts";
import { matchWatchlist, selectCandidates } from "../src/filter.ts";
import { parseWatchlist } from "../src/config.ts";
import { buildCard } from "../src/teams.ts";
import { buildPrompt, fallbackTriage, severityAtLeast } from "../src/triage.ts";
import type { FeedConfig } from "../src/types.ts";

const rss2 = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item><title>HashiCorp has identified unauthorized access within the HCP Terraform environment</title>
<link>https://status.hashicorp.com/incidents/x</link><guid>x</guid>
<pubDate>Wed, 09 Dec 2026 10:13:00 GMT</pubDate><description>&lt;p&gt;Investigating&lt;/p&gt;</description></item>
<item><title>Old item</title><link>https://example.com/old</link><guid>old</guid>
<pubDate>Mon, 01 Jun 2026 00:00:00 GMT</pubDate></item>
</channel></rss>`;

const rdf = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel rdf:about="https://www.jpcert.or.jp/"><title>JPCERT</title><link>https://www.jpcert.or.jp/</link><description>d</description></channel>
<item rdf:about="https://www.jpcert.or.jp/at/2026/at260001.html"><title>注意喚起: Movable Typeの脆弱性</title>
<link>https://www.jpcert.or.jp/at/2026/at260001.html</link><dc:date>2026-12-10T09:00:00+09:00</dc:date></item>
</rdf:RDF>`;

const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>pk</title>
<entry><title>Terraform の新機能</title><link href="https://www.publickey1.jp/blog/26/a.html"/><id>tag:a</id>
<updated>2026-12-09T00:00:00Z</updated><summary>terraform について</summary></entry>
<entry><title>PostgreSQL の話</title><link href="https://www.publickey1.jp/blog/26/b.html"/><id>tag:b</id>
<updated>2026-12-09T00:00:00Z</updated><summary>db</summary></entry></feed>`;

const feed = (id: string, mode: "all" | "watchlist"): FeedConfig => ({
  id,
  name: id,
  type: "rss",
  url: "https://example.com",
  mode,
});

const now = new Date("2026-12-10T12:00:00Z");

test("RSS 2.0 / RDF / Atom を解析できる", async () => {
  const a = await parseFeed(feed("hc", "all"), rss2);
  assert.equal(a.length, 2);
  assert.equal(a[0].link, "https://status.hashicorp.com/incidents/x");
  assert.equal(a[0].snippet, "Investigating");
  assert.ok(a[0].published);

  const b = await parseFeed(feed("jpcert", "all"), rdf);
  assert.equal(b.length, 1);
  assert.match(b[0].title, /Movable Type/);
  assert.equal(b[0].published?.toISOString(), "2026-12-10T00:00:00.000Z");

  const c = await parseFeed(feed("pk", "watchlist"), atom);
  assert.equal(c.length, 2);
  assert.equal(c[0].link, "https://www.publickey1.jp/blog/26/a.html");
});

test("ウォッチリストの照合は単語境界を守る", () => {
  const item = { id: "1", feedId: "f", feedName: "f", mode: "all" as const, title: "unpmatched npm-cli issue", link: "", snippet: "" };
  assert.deepEqual(matchWatchlist(item, ["npm"]), ["npm"]);
  const item2 = { ...item, title: "unpmatched" };
  assert.deepEqual(matchWatchlist(item2, ["npm"]), []);
  assert.deepEqual(matchWatchlist({ ...item, title: "GitHub Actions の障害" }, ["github actions"]), ["github actions"]);
});

test("parseWatchlist はコメント・カンマ・改行を扱う", () => {
  assert.deepEqual(parseWatchlist("Terraform, vercel\n# c\nnext.js # x\n"), ["terraform", "vercel", "next.js"]);
});

test("候補の絞り込み: 既読・期間外・ウォッチリスト不一致を除く", async () => {
  const items = [
    ...(await parseFeed(feed("hc", "all"), rss2)),
    ...(await parseFeed(feed("pk", "watchlist"), atom)),
  ];
  const seen = new Set<string>();
  const got = selectCandidates(items, { seen, watchlist: ["terraform"], lookbackHours: 48, now });
  assert.deepEqual(
    got.map((i) => i.title),
    ["HashiCorp has identified unauthorized access within the HCP Terraform environment", "Terraform の新機能"],
  );
  seen.add(got[0].id);
  assert.equal(selectCandidates(items, { seen, watchlist: ["terraform"], lookbackHours: 48, now }).length, 1);
});

test("GitHub Advisory を Item にする", () => {
  const [it] = parseGithubAdvisories(feed("ghsa", "watchlist"), [
    {
      ghsa_id: "GHSA-xxxx",
      summary: "RCE in foo",
      severity: "critical",
      html_url: "https://github.com/advisories/GHSA-xxxx",
      published_at: "2026-12-10T00:00:00Z",
      vulnerabilities: [{ package: { ecosystem: "npm", name: "next" } }],
    },
  ]);
  assert.equal(it.title, "[critical] RCE in foo");
  assert.match(it.snippet, /npm:next/);
});

test("プロンプトに記事IDとウォッチリストが入る", async () => {
  const items = await parseFeed(feed("hc", "all"), rss2);
  const p = buildPrompt(items, ["terraform"]);
  assert.ok(p.includes(items[0].id));
  assert.ok(p.includes("- terraform"));
});

test("Teams カードは重要度順で、リンクを本文に含む", async () => {
  const items = await parseFeed(feed("hc", "all"), rss2);
  const triaged = fallbackTriage(items, ["terraform"]);
  triaged[1].triage.severity = "critical";
  const card = buildCard(triaged, [{ feedId: "x", message: "HTTP 500" }]) as any;
  const body = card.attachments[0].content.body;
  assert.equal(card.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  assert.match(body[1].items[0].text, /緊急.*Old item/);
  assert.match(body[2].items[0].text, /\(https:\/\/status\.hashicorp\.com\/incidents\/x\)/);
  assert.match(body.at(-1).text, /取得に失敗したフィード: x/);
  assert.ok(JSON.stringify(card).length < 28_000);
});

test("severityAtLeast", () => {
  assert.ok(severityAtLeast("high", "medium"));
  assert.ok(!severityAtLeast("low", "medium"));
});
