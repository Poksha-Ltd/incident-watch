// 影響確認の結果を GitHub Issue にする（同じ記事で二重に作らない）
import type { ImpactVerdict, TriagedItem } from "./types.ts";

const API = process.env.GITHUB_API_URL ?? "https://api.github.com";
export const ISSUE_LABEL = "incident-watch";

export const VERDICT_LABEL: Record<ImpactVerdict, string> = {
  affected: "影響あり",
  possibly_affected: "影響の可能性あり",
  not_affected: "影響なし",
  unknown: "判断できず",
};

const SEVERITY_LABEL: Record<string, string> = {
  critical: "緊急", high: "高", medium: "中", low: "低", none: "—",
};

export function issueMarker(itemId: string): string {
  return `<!-- incident-watch:${itemId} -->`;
}

export function buildIssue(item: TriagedItem): { title: string; body: string } {
  const imp = item.impact!;
  const evidence = imp.evidence.length
    ? imp.evidence
        .map((e) => `- \`${e.file}\`（${e.term}）${e.lines.length ? "\n" + e.lines.map((l) => `  - \`${l.replace(/`/g, "'")}\``).join("\n") : ""}`)
        .join("\n")
    : "- （自動抽出された根拠はありません）";
  const actions = imp.actions.length ? imp.actions.map((a) => `- [ ] ${a}`).join("\n") : "- （なし）";
  const body = `${issueMarker(item.id)}
## ${VERDICT_LABEL[imp.verdict]}

${imp.reasoning}

| | |
|---|---|
| インシデント | [${item.title.replace(/\|/g, "\\|")}](${item.link}) |
| 出典 | ${item.feedName} |
| 重要度（一次選別） | ${SEVERITY_LABEL[item.triage.severity] ?? item.triage.severity} |
| 要約 | ${item.triage.summary.replace(/\|/g, "\\|")} |

## 推奨対応
${actions}

## 根拠（自動抽出）
${evidence}

---
この Issue は [incident-watch](https://github.com/Poksha-Ltd/incident-watch) が自動で作成しました。判定は記事の抜粋とリポジトリ内のファイルだけに基づくため、一次情報（ベンダーの公式発表）で必ず確認してください。`;
  const prefix = imp.verdict === "affected" ? "【影響あり】" : imp.verdict === "possibly_affected" ? "【要確認】" : "【判断できず】";
  return { title: `${prefix}${item.title}`.slice(0, 240), body };
}

async function gh(path: string, init: RequestInit = {}) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN がありません");
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  return res;
}

/** 既に同じ記事の Issue があればその URL を返す */
async function findExisting(repo: string, itemId: string): Promise<string | undefined> {
  const res = await gh(`/repos/${repo}/issues?labels=${ISSUE_LABEL}&state=all&per_page=100`);
  if (!res.ok) return undefined;
  const list = (await res.json()) as { html_url: string; body?: string }[];
  return list.find((i) => i.body?.includes(issueMarker(itemId)))?.html_url;
}

export async function createIssue(repo: string, item: TriagedItem): Promise<string> {
  const existing = await findExisting(repo, item.id);
  if (existing) return existing;
  // ラベルがなければ作る（既にあれば 422 が返るだけ）
  await gh(`/repos/${repo}/labels`, {
    method: "POST",
    body: JSON.stringify({ name: ISSUE_LABEL, color: "d93f0b", description: "incident-watch が作成したセキュリティ情報" }),
  });
  const { title, body } = buildIssue(item);
  const res = await gh(`/repos/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify({ title, body, labels: [ISSUE_LABEL] }),
  });
  if (!res.ok) throw new Error(`Issue の作成に失敗: HTTP ${res.status} ${await res.text()}（permissions に issues: write が必要です）`);
  return ((await res.json()) as { html_url: string }).html_url;
}
