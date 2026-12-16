import type { Severity, TriagedItem } from "./types.ts";
import { SEVERITY_ORDER } from "./triage.ts";
import { VERDICT_LABEL } from "./github.ts";

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "🔴 緊急",
  high: "🟠 高",
  medium: "🟡 中",
  low: "⚪ 低",
  none: "—",
};

const CATEGORY_LABEL: Record<string, string> = {
  "supply-chain": "サプライチェーン",
  "saas-breach": "SaaS侵害",
  vulnerability: "脆弱性",
  outage: "障害",
  other: "その他",
};

/** Adaptive Card の markdown でリンク文字列が壊れないようにする */
function escapeMd(s: string): string {
  return s.replace(/([\[\]])/g, "\\$1");
}

/**
 * Teams の Workflows（「Teams Webhook 要求を受信したとき」トリガー）に送る Adaptive Card。
 * Workflows ではボタン（Action.OpenUrl）が表示されないことがあるため、リンクは本文の markdown で張る。
 */
export function buildCard(
  items: TriagedItem[],
  errors: { feedId: string; message: string }[],
  triageFailed = false,
  label = "",
) {
  const sorted = [...items].sort(
    (a, b) => SEVERITY_ORDER.indexOf(b.triage.severity) - SEVERITY_ORDER.indexOf(a.triage.severity),
  );
  const body: unknown[] = [
    {
      type: "TextBlock",
      text: `インシデントウォッチ${label ? `（${label}）` : ""}: ${items.length}件`,
      weight: "Bolder",
      size: "Medium",
      wrap: true,
    },
  ];
  for (const it of sorted) {
    const t = it.triage;
    body.push({
      type: "Container",
      separator: true,
      spacing: "Medium",
      items: [
        {
          type: "TextBlock",
          wrap: true,
          text: `${SEVERITY_LABEL[t.severity]}｜${CATEGORY_LABEL[t.category] ?? t.category}｜[${escapeMd(it.title)}](${it.link})`,
        },
        { type: "TextBlock", wrap: true, spacing: "Small", text: t.summary },
        ...(t.relevance
          ? [{ type: "TextBlock", wrap: true, spacing: "Small", isSubtle: true, text: `関係: ${t.relevance}` }]
          : []),
        ...(it.impact
          ? [
              {
                type: "TextBlock",
                wrap: true,
                spacing: "Small",
                weight: "Bolder",
                text: `影響確認: ${VERDICT_LABEL[it.impact.verdict]}${it.impact.issueUrl ? `（[Issue](${it.impact.issueUrl})）` : ""}`,
              },
            ]
          : []),
        {
          type: "TextBlock",
          wrap: true,
          spacing: "Small",
          isSubtle: true,
          size: "Small",
          text: `${it.feedName}${it.published ? `・${it.published.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`,
        },
      ],
    });
  }
  if (triageFailed) {
    body.push({
      type: "TextBlock",
      separator: true,
      wrap: true,
      color: "Attention",
      size: "Small",
      text: "Claude での選別に失敗したため、ウォッチリストとの一致だけで判定しています（Actions のログを確認してください）",
    });
  }
  if (errors.length) {
    body.push({
      type: "TextBlock",
      separator: true,
      wrap: true,
      isSubtle: true,
      size: "Small",
      text: `取得に失敗したフィード: ${errors.map((e) => e.feedId).join(", ")}`,
    });
  }
  return {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.4",
          msteams: { width: "Full" },
          body,
        },
      },
    ],
  };
}

export async function postToTeams(webhookUrl: string, payload: unknown): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  // Workflows のトリガーは 202 Accepted を返す
  if (!res.ok) throw new Error(`Teams への送信に失敗: HTTP ${res.status} ${await res.text()}`);
}
