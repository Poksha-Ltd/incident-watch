import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { parse } from "yaml";
import type { FeedConfig } from "./types.ts";

export async function loadFeeds(path = process.env.FEEDS_PATH || "feeds.yaml"): Promise<FeedConfig[]> {
  const doc = parse(await readFile(path, "utf8")) as { feeds?: FeedConfig[] };
  const feeds = doc.feeds ?? [];
  for (const f of feeds) {
    if (!f.id || !f.name || !f.type || !f.mode) {
      throw new Error(`feeds.yaml: id/name/type/mode は必須です: ${JSON.stringify(f)}`);
    }
    if (f.type === "rss" && !f.url) throw new Error(`feeds.yaml: ${f.id} に url がありません`);
    if (f.type === "hn-search" && !f.query) throw new Error(`feeds.yaml: ${f.id} に query がありません`);
  }
  return feeds;
}

/** "a, b\nc # comment" のような文字列を語の配列にする */
export function parseWatchlist(text: string): string[] {
  return text
    .split(/\r?\n|,/)
    .map((l) => l.replace(/#.*$/, "").trim().toLowerCase())
    .filter((l) => l.length > 0);
}

/**
 * ウォッチリストの読み込み順:
 *   1. 環境変数 WATCHLIST（GitHub Actions の Repository variable を想定）
 *   2. ローカルの watchlist.txt（.gitignore 済み）
 */
export async function loadWatchlist(): Promise<string[]> {
  if (process.env.WATCHLIST?.trim()) return parseWatchlist(process.env.WATCHLIST);
  if (existsSync("watchlist.txt")) return parseWatchlist(await readFile("watchlist.txt", "utf8"));
  return [];
}

export const settings = {
  /** これより古い記事は無視する（時間） */
  lookbackHours: Number(process.env.LOOKBACK_HOURS ?? 48),
  /** この重要度以上を通知する */
  minSeverity: (process.env.MIN_SEVERITY ?? "medium") as "critical" | "high" | "medium" | "low",
  model: process.env.TRIAGE_MODEL ?? "claude-haiku-5-5",
  /** 1回の通知に載せる最大件数 */
  maxNotify: Number(process.env.MAX_NOTIFY ?? 15),
  statePath: process.env.STATE_PATH ?? ".state/seen.json",
  /** 通知の見出しに付ける名前（既定はリポジトリ名） */
  label: process.env.LABEL || process.env.GITHUB_REPOSITORY || "",
  /** 棚卸しと影響確認の対象リポジトリ（actions/checkout 済みのディレクトリ） */
  repoRoot: process.env.REPO_ROOT || process.env.GITHUB_WORKSPACE || "",
  autoInventory: (process.env.AUTO_INVENTORY ?? "true") !== "false",
  /** この重要度以上で、リポジトリ由来の語に一致したものを影響確認する */
  impactMinSeverity: (process.env.IMPACT_MIN_SEVERITY ?? "high") as "critical" | "high" | "medium" | "low",
  impactModel: process.env.IMPACT_MODEL ?? "claude-sonnet-5-5",
  createIssues: (process.env.CREATE_ISSUES ?? "true") !== "false",
  /** 指定された記事についてだけ影響確認する（フィードの収集はしない） */
  incidentUrl: process.env.INCIDENT_URL ?? "",
};
