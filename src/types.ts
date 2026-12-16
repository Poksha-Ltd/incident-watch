export type FeedMode = "all" | "watchlist";

export interface FeedConfig {
  id: string;
  name: string;
  type: "rss" | "github-advisories";
  url?: string;
  mode: FeedMode;
}

/** 各フィードから取り出した記事を正規化したもの */
export interface Item {
  /** フィードをまたいで一意なID（feedId + guid/link） */
  id: string;
  feedId: string;
  feedName: string;
  mode: FeedMode;
  title: string;
  link: string;
  published?: Date;
  /** 本文の冒頭（選別とキーワード照合に使う） */
  snippet: string;
}

export type Severity = "critical" | "high" | "medium" | "low" | "none";

export interface TriageResult {
  id: string;
  severity: Severity;
  category: "supply-chain" | "saas-breach" | "vulnerability" | "outage" | "other";
  /** 日本語の要約（2行程度） */
  summary: string;
  /** ウォッチリストとの関係（なければ空文字） */
  relevance: string;
  matched: string[];
}

export interface TriagedItem extends Item {
  triage: TriageResult;
}
