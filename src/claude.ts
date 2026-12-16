import Anthropic from "@anthropic-ai/sdk";

// Workload Identity Federation では、GitHub の OIDC トークンを Anthropic のトークンに交換する。
// 同じ OIDC トークンを2回交換すると再利用として拒否されるため、クライアントは1つだけ作って使い回す。
let client: Anthropic | undefined;

export function claude(): Anthropic {
  client ??= new Anthropic();
  return client;
}

/**
 * ツール呼び出しで構造化された結果を受け取る。
 * モデルによってはツールの強制指定（tool_choice: tool）に対応していないため、
 * 断られたら auto に切り替えて、プロンプトでツールを使うよう指示する。
 */
export async function callTool<T>(params: {
  model: string;
  max_tokens: number;
  tool: { name: string; description: string; input_schema: { type: "object"; [k: string]: unknown } };
  prompt: string;
}): Promise<T | undefined> {
  const base = {
    model: params.model,
    max_tokens: params.max_tokens,
    tools: [params.tool],
    messages: [{ role: "user" as const, content: params.prompt }],
  };
  let res;
  try {
    res = await claude().messages.create({ ...base, tool_choice: { type: "tool", name: params.tool.name } });
  } catch (e) {
    if (!/tool_choice/.test(String((e as Error).message))) throw e;
    res = await claude().messages.create({
      ...base,
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: `${params.prompt}\n\n必ず ${params.tool.name} ツールを1回呼び出して結果を返してください。` }],
    });
  }
  const block = res.content.find((b) => b.type === "tool_use");
  return block?.type === "tool_use" ? (block.input as T) : undefined;
}
