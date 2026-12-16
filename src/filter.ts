import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Item } from "./types.ts";

/** 既に処理した記事IDの集合。GitHub Actions のキャッシュで実行をまたいで保持する */
export async function loadSeen(path: string): Promise<Set<string>> {
  try {
    return new Set(JSON.parse(await readFile(path, "utf8")) as string[]);
  } catch {
    return new Set();
  }
}

export async function saveSeen(path: string, seen: Set<string>, keep = 5000): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // 古いものから捨てる（Set は挿入順を保つ）
  const arr = [...seen].slice(-keep);
  await writeFile(path, JSON.stringify(arr));
}

/** ウォッチリストの語のうち、記事に含まれるもの */
const ECOSYSTEM_PREFIX = /\b(npm|pip|go|rubygems|composer|actions|maven|nuget|rust|pub|swift|erlang):/g;

export function matchWatchlist(item: Item, watchlist: string[]): string[] {
  const hay = `${item.title} ${item.snippet}`.toLowerCase();
  // GitHub Advisory の "npm:foo" のエコシステム名に、ウォッチ語の "npm" や "go" が当たらないようにする
  const bareHay = hay.replace(ECOSYSTEM_PREFIX, " ");
  return watchlist.filter((w) => {
    if (/^(npm|pip|go|rubygems|composer|actions|maven|nuget|rust|pub|swift|erlang):/.test(w)) return hay.includes(w);
    // 英数字だけの短い語は単語境界で照合（"npm" が "unpmatched" に当たらないように）
    if (/^[a-z0-9]+$/.test(w)) return new RegExp(`(^|[^a-z0-9])${w}([^a-z0-9]|$)`).test(bareHay);
    return bareHay.includes(w);
  });
}

export interface FilterOptions {
  seen: Set<string>;
  watchlist: string[];
  lookbackHours: number;
  now?: Date;
}

/**
 * 選別に回す記事を絞る。
 * - 既に見た記事、古すぎる記事は除外
 * - mode: watchlist のフィードはウォッチリストに当たったものだけ残す
 */
export function selectCandidates(items: Item[], opts: FilterOptions): Item[] {
  const now = opts.now ?? new Date();
  const cutoff = now.getTime() - opts.lookbackHours * 3600_000;
  const unique = new Map<string, Item>();
  for (const it of items) {
    if (opts.seen.has(it.id) || unique.has(it.id)) continue;
    if (it.published && it.published.getTime() < cutoff) continue;
    if (it.mode === "watchlist" && matchWatchlist(it, opts.watchlist).length === 0) continue;
    unique.set(it.id, it);
  }
  return [...unique.values()];
}
