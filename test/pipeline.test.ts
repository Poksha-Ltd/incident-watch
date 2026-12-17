import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFeed, parseGithubAdvisories } from "../src/collect.ts";
import { matchWatchlist, selectCandidates } from "../src/filter.ts";
import { parseWatchlist } from "../src/config.ts";
import { buildCard } from "../src/teams.ts";
import { buildPrompt, fallbackTriage, hasClaudeCredentials, severityAtLeast } from "../src/triage.ts";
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

test("hasClaudeCredentials: API キーか、WIF の4項目がそろっているとき", () => {
  assert.ok(hasClaudeCredentials({ ANTHROPIC_API_KEY: "k" }));
  assert.ok(!hasClaudeCredentials({}));
  const wif = {
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_x",
    ANTHROPIC_ORGANIZATION_ID: "org",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_x",
    ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/jwt",
  };
  assert.ok(hasClaudeCredentials(wif));
  assert.ok(!hasClaudeCredentials({ ...wif, ANTHROPIC_IDENTITY_TOKEN_FILE: "" }));
});

// --- 棚卸し・影響確認・Slack ---
import { buildInventory, collectEvidence, redact } from "../src/inventory.ts";
import { buildImpactPrompt, needsImpactCheck } from "../src/impact.ts";
import { buildIssue, issueMarker } from "../src/github.ts";
import { buildSlackMessage, esc } from "../src/slack.ts";
import { fileURLToPath } from "node:url";

const fixtureRoot = fileURLToPath(new URL("./fixtures/repo", import.meta.url));

test("棚卸し: SaaS・クラウド・CI・認証情報の預け先を拾い、パッケージ個別の語は作らない", async () => {
  const inv = await buildInventory(fixtureRoot);
  const terms = [...inv.keys()];
  for (const t of [
    "next.js", "supabase", "pnpm", "npm", "github actions", "hashicorp/setup-terraform", "actions/checkout",
    "aws-actions/configure-aws-credentials", "aws", "alpine", "docker", "node.js", "postgresql", "terraform",
    "hashicorp", "hcp terraform", "stripe", "vercel", "cloudflare", "azure", "logic apps", "power automate",
  ]) assert.ok(terms.includes(t), `missing ${t}`);
  // パッケージ個別の脆弱性は Dependabot に任せる
  assert.ok(!terms.some((t) => /^(npm|pip|actions):/.test(t)), "接頭辞付きの語は作らない");
  for (const t of ["react", "jose", "fast-xml-parser", "vitest"]) assert.ok(!terms.includes(t), `should not include ${t}`);
  assert.ok(!terms.some((t) => t.includes("should-not-appear")));
  assert.ok(!terms.some((t) => t.includes("local-action")));
  // 認証情報の預け先（Secret 名）から拾えている
  assert.ok(inv.get("hcp terraform")!.has(".github/workflows/deploy.yml"));
  assert.ok(inv.get("logic apps")!.has("src/notify.py"));
});

test("影響確認: 根拠の行を集め、署名やトークンは伏せる", async () => {
  const inv = await buildInventory(fixtureRoot);
  const ev = await collectEvidence(fixtureRoot, inv, "logic apps");
  assert.equal(ev[0].file, "src/notify.py");
  assert.match(ev[0].lines[0], /logic\.azure\.com/);
  assert.ok(!ev[0].lines[0].includes("AbCdEfGhIjKlMnOp"), "sig は伏せる");
  assert.ok(!ev[0].lines[0].includes("20e894ffc8c848479ddf0638b38bdd98"), "長い ID は伏せる");
  assert.match(redact('API_KEY = "sk-abc123"'), /API_KEY = "\*\*\*/);

  const [item] = fallbackTriage(await parseFeed(feed("hc", "all"), rss2), ["terraform"]);
  item.triage.matched = ["hcp terraform", "unrelated"];
  assert.ok(needsImpactCheck(item, inv));
  item.triage.matched = ["unrelated"];
  assert.ok(!needsImpactCheck(item, inv));

  const tf = await collectEvidence(fixtureRoot, inv, "hcp terraform");
  const p = buildImpactPrompt(item, "org/repo", tf.map((e) => ({ term: "hcp terraform", ...e })));
  assert.ok(p.includes("infra/main.tf"));
  assert.ok(p.includes("org/repo"));
});

test("Issue 本文に重複防止のマーカーと根拠が入る", async () => {
  const [item] = fallbackTriage(await parseFeed(feed("hc", "all"), rss2), ["terraform"]);
  item.impact = {
    verdict: "possibly_affected",
    reasoning: "infra/main.tf で HCP Terraform を使っています。",
    actions: ["TFE_TOKEN をローテーションする"],
    evidence: [{ term: "hcp terraform", file: "infra/main.tf", lines: ["L2: cloud { organization = \"x\" }"] }],
  };
  const { title, body } = buildIssue(item);
  assert.match(title, /^【要確認】/);
  assert.ok(body.startsWith(issueMarker(item.id)));
  assert.ok(body.includes("- [ ] TFE_TOKEN をローテーションする"));
  assert.ok(body.includes("`infra/main.tf`"));
});

test("Slack メッセージ: 見出し・エスケープ・ブロック数の上限", async () => {
  const items = fallbackTriage(await parseFeed(feed("hc", "all"), rss2), ["terraform"]);
  items[0].title = "a <b> & c";
  const msg = buildSlackMessage(items, "org/repo", [], true) as any;
  assert.match(msg.text, /（org\/repo）: 2件/);
  assert.ok(JSON.stringify(msg).includes("a &lt;b&gt; &amp; c"));
  assert.equal(esc("<x>"), "&lt;x&gt;");
  const many = Array.from({ length: 30 }, () => items[0]);
  assert.ok((buildSlackMessage(many, "", []) as any).blocks.length <= 50);
});

test("GitHub Advisory のエコシステム名（npm:）にウォッチ語 npm は当たらない", () => {
  const item = { id: "1", feedId: "ghsa", feedName: "ghsa", mode: "watchlist" as const, title: "[high] tedious: loop", link: "", snippet: "packages: npm:tedious. desc" };
  assert.deepEqual(matchWatchlist(item, ["npm", "node.js"]), []);
  assert.deepEqual(matchWatchlist(item, ["npm:tedious"]), ["npm:tedious"]);
  assert.deepEqual(matchWatchlist({ ...item, snippet: "packages: npm:next. a Next.js bug" }, ["npm:next", "next.js", "npm"]), ["npm:next", "next.js"]);
  assert.deepEqual(matchWatchlist({ ...item, title: "npm registry outage" }, ["npm"]), ["npm"]);
});

test("capSeverity: 関係ない記事は low まで。エコシステム規模のサプライチェーン攻撃は残す", async () => {
  const { capSeverity } = await import("../src/triage.ts");
  const base = { id: "x", summary: "", relevance: "", matched: [] as string[] };
  assert.equal(capSeverity({ ...base, severity: "medium", category: "saas-breach", related: false }).severity, "low");
  assert.equal(capSeverity({ ...base, severity: "critical", category: "vulnerability", related: false }).severity, "low");
  assert.equal(capSeverity({ ...base, severity: "high", category: "supply-chain", related: false }).severity, "high");
  assert.equal(capSeverity({ ...base, severity: "medium", category: "vulnerability", related: true }).severity, "medium");
});

test("手動指定の記事: HTML からタイトルと本文を取り出す", async () => {
  const { itemFromHtml } = await import("../src/collect.ts");
  const html = `<html><head><title>x</title><meta property="og:title" content="HCP Terraform &amp; incident"><meta name="description" content="Unauthorized access"></head>
  <body><nav>menu</nav><script>var a=1</script><p>HashiCorp detected activity in HCP Terraform.</p><footer>f</footer></body></html>`;
  const it = itemFromHtml("https://example.com/i/1", html);
  assert.equal(it.title, "HCP Terraform & incident");
  assert.equal(it.feedId, "manual");
  assert.match(it.snippet, /Unauthorized access HashiCorp detected activity in HCP Terraform\./);
  assert.ok(!it.snippet.includes("menu") && !it.snippet.includes("var a"));
});

test("Hacker News の検索結果を Item にする", async () => {
  const { parseHnHits } = await import("../src/collect.ts");
  const f = { id: "hn", name: "HN", type: "hn-search" as const, query: "x", mode: "all" as const };
  const [a, b] = parseHnHits(f, [
    { objectID: "1", title: "Attack on HashiCorp", url: "https://example.com/a", created_at: "2026-12-13T00:00:00Z" },
    { objectID: "2", title: "Ask HN", story_text: "<p>hello</p>", created_at: "2026-12-14T00:00:00Z" },
  ]);
  assert.equal(a.link, "https://example.com/a");
  assert.equal(b.link, "https://news.ycombinator.com/item?id=2");
  assert.equal(b.snippet, "hello");
  assert.equal(a.published?.toISOString(), "2026-12-13T00:00:00.000Z");
});
