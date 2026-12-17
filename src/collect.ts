import Parser from "rss-parser";
import { createHash } from "node:crypto";
import type { FeedConfig, Item } from "./types.ts";

const USER_AGENT = "incident-watch (+https://github.com/Poksha-Ltd/incident-watch)";
const parser = new Parser();

export async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  // 一時的な失敗（タイムアウト、5xx、429）は少し待って1回だけやり直す
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, ...headers },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return await res.text();
      const err = new Error(`HTTP ${res.status} ${res.statusText}`);
      if (attempt === 0 && (res.status >= 500 || res.status === 429)) throw Object.assign(err, { retry: true });
      throw err;
    } catch (e) {
      const retriable = (e as { retry?: boolean }).retry || (e as Error).name === "TimeoutError";
      if (attempt === 0 && retriable) {
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      throw e;
    }
  }
}

export function stripHtml(s: string): string {
  return s.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

export function makeId(feedId: string, key: string): string {
  return `${feedId}:${createHash("sha1").update(key).digest("hex").slice(0, 16)}`;
}

/** RSS/Atom/RDF の文字列を Item[] にする（テストからも使う） */
export async function parseFeed(feed: FeedConfig, xml: string): Promise<Item[]> {
  const parsed = await parser.parseString(xml);
  return parsed.items.map((it) => {
    const link = it.link ?? "";
    const key = it.guid ?? it.id ?? link ?? it.title ?? "";
    const dateStr = it.isoDate ?? it.pubDate ?? (it as Record<string, unknown>)["dc:date"];
    const date = typeof dateStr === "string" ? new Date(dateStr) : undefined;
    return {
      id: makeId(feed.id, String(key)),
      feedId: feed.id,
      feedName: feed.name,
      mode: feed.mode,
      title: (it.title ?? "(no title)").trim(),
      link,
      published: date && !Number.isNaN(date.getTime()) ? date : undefined,
      snippet: stripHtml(it.contentSnippet ?? it.content ?? it.summary ?? "").slice(0, 600),
    };
  });
}

interface GhAdvisory {
  ghsa_id: string;
  summary: string;
  description?: string;
  severity?: string;
  html_url: string;
  published_at: string;
  vulnerabilities?: { package?: { ecosystem?: string; name?: string } }[];
}

export function parseGithubAdvisories(feed: FeedConfig, list: GhAdvisory[]): Item[] {
  return list.map((a) => {
    const pkgs = (a.vulnerabilities ?? [])
      .map((v) => `${v.package?.ecosystem ?? "?"}:${v.package?.name ?? "?"}`)
      .join(", ");
    return {
      id: makeId(feed.id, a.ghsa_id),
      feedId: feed.id,
      feedName: feed.name,
      mode: feed.mode,
      title: `[${a.severity ?? "unknown"}] ${a.summary}`,
      link: a.html_url,
      published: new Date(a.published_at),
      snippet: `packages: ${pkgs}. ${(a.description ?? "").replace(/\s+/g, " ")}`.slice(0, 600),
    };
  });
}

interface HnHit {
  objectID: string;
  title?: string;
  url?: string;
  story_text?: string;
  created_at: string;
}

/** Hacker News の検索 API（Algolia）の結果を Item にする */
export function parseHnHits(feed: FeedConfig, hits: HnHit[]): Item[] {
  return hits.map((h) => ({
    id: makeId(feed.id, h.objectID),
    feedId: feed.id,
    feedName: feed.name,
    mode: feed.mode,
    title: (h.title ?? "(no title)").trim(),
    link: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    published: new Date(h.created_at),
    snippet: stripHtml(h.story_text ?? "").slice(0, 600),
  }));
}

async function collectOne(feed: FeedConfig): Promise<Item[]> {
  if (feed.type === "rss") {
    return parseFeed(feed, await fetchText(feed.url!));
  }
  if (feed.type === "hn-search") {
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=50&query=${encodeURIComponent(feed.query ?? "")}`;
    return parseHnHits(feed, (JSON.parse(await fetchText(url)) as { hits: HnHit[] }).hits);
  }
  // GitHub Advisory Database（認証なしでも取得できるが、GITHUB_TOKEN があればレート制限が緩む）
  const headers: Record<string, string> = { accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const url =
    feed.url ??
    "https://api.github.com/advisories?type=reviewed&sort=published&direction=desc&per_page=100";
  return parseGithubAdvisories(feed, JSON.parse(await fetchText(url, headers)) as GhAdvisory[]);
}

export interface CollectResult {
  items: Item[];
  errors: { feedId: string; message: string }[];
}

/** 全フィードを並列に取得する。1つ失敗しても他は続ける */
export async function collectAll(feeds: FeedConfig[]): Promise<CollectResult> {
  const results = await Promise.allSettled(feeds.map(collectOne));
  const items: Item[] = [];
  const errors: CollectResult["errors"] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") items.push(...r.value);
    else errors.push({ feedId: feeds[i].id, message: String(r.reason?.message ?? r.reason) });
  });
  return { items, errors };
}

/** 手動で指定された記事（URL）を Item にする。本文の冒頭を抜粋として使う */
export function itemFromHtml(url: string, html: string): Item {
  const title =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i)?.[1] ??
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ??
    url;
  const desc = html.match(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]+content=["']([^"']+)/i)?.[1] ?? "";
  const body = stripHtml(
    html
      .replace(/<head[\s\S]*?<\/head>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, " "),
  );
  const decode = (t: string) =>
    t.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  return {
    id: makeId("manual", url),
    feedId: "manual",
    feedName: "手動指定",
    mode: "all",
    title: decode(stripHtml(title)),
    link: url,
    published: new Date(),
    snippet: decode(`${desc} ${body}`).slice(0, 2000),
  };
}

export async function fetchIncident(url: string): Promise<Item> {
  return itemFromHtml(url, await fetchText(url));
}
