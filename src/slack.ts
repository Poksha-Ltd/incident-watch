// Slack の Incoming Webhook に送るメッセージ（Block Kit）
import type { Severity, TriagedItem } from "./types.ts";
import { SEVERITY_ORDER } from "./triage.ts";
import { VERDICT_LABEL } from "./github.ts";

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: ":red_circle: 緊急",
  high: ":large_orange_circle: 高",
  medium: ":large_yellow_circle: 中",
  low: ":white_circle: 低",
  none: "—",
};

const CATEGORY_LABEL: Record<string, string> = {
  "supply-chain": "サプライチェーン",
  "saas-breach": "SaaS侵害",
  vulnerability: "脆弱性",
  outage: "障害",
  other: "その他",
};

/** Slack の mrkdwn で特別な意味を持つ文字をエスケープする */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function buildSlackMessage(
  items: TriagedItem[],
  label: string,
  errors: { feedId: string; message: string }[],
  triageFailed = false,
) {
  const sorted = [...items].sort(
    (a, b) => SEVERITY_ORDER.indexOf(b.triage.severity) - SEVERITY_ORDER.indexOf(a.triage.severity),
  );
  const header = `インシデントウォッチ${label ? `（${label}）` : ""}: ${items.length}件`;
  const blocks: unknown[] = [{ type: "header", text: { type: "plain_text", text: header.slice(0, 150) } }];
  for (const it of sorted) {
    const t = it.triage;
    const lines = [
      `*${SEVERITY_LABEL[t.severity]}｜${CATEGORY_LABEL[t.category] ?? t.category}*｜<${it.link}|${esc(it.title)}>`,
      esc(t.summary),
    ];
    if (t.relevance) lines.push(`_関係: ${esc(t.relevance)}_`);
    if (it.impact) {
      const issue = it.impact.issueUrl ? ` <${it.impact.issueUrl}|Issue>` : "";
      lines.push(`*影響確認: ${VERDICT_LABEL[it.impact.verdict]}*${issue}`);
    }
    blocks.push({ type: "divider" });
    blocks.push({ type: "section", text: { type: "mrkdwn", text: lines.join("\n").slice(0, 2900) } });
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: esc(`${it.feedName}${it.published ? `・${it.published.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`) }],
    });
  }
  const notes: string[] = [];
  if (triageFailed) notes.push(":warning: Claude での選別に失敗したため、ウォッチリストとの一致だけで判定しています");
  if (errors.length) notes.push(`取得に失敗したフィード: ${errors.map((e) => e.feedId).join(", ")}`);
  if (notes.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: esc(notes.join("\n")) }] });
  // Slack のブロック数上限（50）を超えないようにする
  return { text: header, blocks: blocks.slice(0, 50) };
}

export async function postToSlack(webhookUrl: string, payload: unknown): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Slack への送信に失敗: HTTP ${res.status} ${await res.text()}`);
}
