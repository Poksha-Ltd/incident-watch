// チェックアウトされたリポジトリから「使っている SaaS・クラウド・CI・基盤」を機械的に抜き出す。
// 依存パッケージ個別の脆弱性は Dependabot に任せ、ここでは
//   - どのサービスを使っているか（SDK、IaC の provider、デプロイ設定、ソース中のドメイン）
//   - どこに認証情報を預けているか（環境変数名、Actions の Secret 名）
//   - どの外部 Action・ベースイメージに依存しているか
// を拾う。抜き出した語はウォッチリストに足し、影響確認の根拠（どのファイルに出てくるか）にも使う。
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, basename, extname } from "node:path";

/** 語 → その語の根拠になったファイル（リポジトリからの相対パス） */
export type Inventory = Map<string, Set<string>>;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".next", ".nuxt", ".turbo", ".cache",
  "vendor", "coverage", ".venv", "venv", "__pycache__", "target", ".terraform", "cdk.out",
  ".incident-watch-state",
]);
const MAX_FILES = 20_000;
const MAX_DEPTH = 8;
const MAX_FILE_BYTES = 1_000_000;

/** パッケージ（SDK）→ サービス名。npm と pip の両方を見る */
const PACKAGE_SERVICES: [RegExp, string[]][] = [
  // npm
  [/^next$/, ["next.js"]],
  [/^(aws-cdk-lib|aws-cdk)$/, ["aws-cdk", "aws"]],
  [/^(@aws-sdk\/.*|aws-sdk|aws-amplify|@aws-amplify\/.*)$/, ["aws"]],
  [/^@supabase\//, ["supabase"]],
  [/^@vercel\//, ["vercel"]],
  [/^(firebase|firebase-admin|firebase-tools|@firebase\/.*)$/, ["firebase", "google cloud"]],
  [/^@sentry\//, ["sentry"]],
  [/^(stripe|@stripe\/.*)$/, ["stripe"]],
  [/^@anthropic-ai\//, ["anthropic"]],
  [/^(openai|@openai\/.*)$/, ["openai"]],
  [/^(wrangler|@cloudflare\/.*)$/, ["cloudflare"]],
  [/^@slack\//, ["slack"]],
  [/^@google-cloud\//, ["google cloud"]],
  [/^@googlemaps\//, ["google maps"]],
  [/^@azure\//, ["azure"]],
  [/^(@azure\/msal.*|@microsoft\/microsoft-graph-client)$/, ["microsoft 365", "entra"]],
  [/^@sendgrid\//, ["sendgrid"]],
  [/^twilio$/, ["twilio"]],
  [/^@clerk\//, ["clerk"]],
  [/^(auth0|@auth0\/.*)$/, ["auth0"]],
  [/^(@datadog\/.*|dd-trace)$/, ["datadog"]],
  [/^@planetscale\//, ["planetscale", "mysql"]],
  [/^@neondatabase\//, ["neon", "postgresql"]],
  [/^@upstash\//, ["upstash", "redis"]],
  [/^(mapbox-gl|@mapbox\/.*)$/, ["mapbox"]],
  [/^resend$/, ["resend"]],
  [/^(posthog-js|posthog-node)$/, ["posthog"]],
  [/^@modelcontextprotocol\//, ["mcp"]],
  [/^@octokit\//, ["github"]],
  // pip
  [/^(boto3|botocore)$/, ["aws"]],
  [/^google-cloud-/, ["google cloud"]],
  [/^azure-/, ["azure"]],
  [/^(msal|msgraph-sdk|o365)$/, ["microsoft 365", "entra"]],
  [/^sentry-sdk$/, ["sentry"]],
  [/^anthropic$/, ["anthropic"]],
  [/^slack[-_]sdk$/, ["slack"]],
  [/^(pymysql|mysqlclient|mysql-connector-python)$/, ["mysql"]],
  [/^(psycopg2?(-binary)?|psycopg|asyncpg)$/, ["postgresql"]],
  [/^supabase$/, ["supabase"]],
  [/^sendgrid$/, ["sendgrid"]],
  [/^(datadog|ddtrace)$/, ["datadog"]],
];

/** 環境変数名・Secret 名の接頭辞 → サービス名（＝そのサービスの認証情報を持っている） */
const SECRET_PREFIXES: [RegExp, string][] = [
  [/^STRIPE_/, "stripe"], [/^SENTRY_/, "sentry"], [/^(NEXT_PUBLIC_)?SUPABASE_/, "supabase"],
  [/^AWS_/, "aws"], [/^OPENAI_/, "openai"], [/^ANTHROPIC_/, "anthropic"], [/^SLACK_/, "slack"],
  [/^(NEXT_PUBLIC_)?FIREBASE_/, "firebase"], [/^SENDGRID_/, "sendgrid"], [/^TWILIO_/, "twilio"],
  [/^AUTH0_/, "auth0"], [/^(NEXT_PUBLIC_)?CLERK_/, "clerk"], [/^(NEXT_PUBLIC_)?(DATADOG_|DD_)/, "datadog"],
  [/^GRAFANA_/, "grafana"], [/^(REDIS_|UPSTASH_)/, "redis"], [/^MONGO/, "mongodb"],
  [/^RESEND_/, "resend"], [/^(NEXT_PUBLIC_)?POSTHOG_/, "posthog"], [/^VERCEL_/, "vercel"],
  [/^(CLOUDFLARE_|CF_|TURNSTILE_)/, "cloudflare"], [/^(TFE_|TF_TOKEN_APP_TERRAFORM_IO|TF_API_TOKEN)/, "hcp terraform"],
  [/^(GOOGLE_CLOUD_|GCP_|GCLOUD_)/, "google cloud"], [/^(NEXT_PUBLIC_)?GOOGLE_MAPS/, "google maps"],
  [/^(AZURE_|ARM_)/, "azure"], [/^(MICROSOFT_|MS_GRAPH|GRAPH_|TEAMS_)/, "microsoft 365"],
  [/^(NEXT_PUBLIC_)?MAPBOX/, "mapbox"], [/^(NPM_TOKEN|NODE_AUTH_TOKEN)$/, "npm"],
  [/^(DOCKERHUB_|DOCKER_)/, "docker"], [/^NETLIFY_/, "netlify"], [/^FLY_/, "fly.io"],
  [/^(GITHUB_APP_|GH_PAT$|GH_TOKEN$|PAT_)/, "github"], [/^CODECOV_/, "codecov"],
  [/^(GA_|GA4_|GOOGLE_ANALYTICS)/, "google analytics"], [/^GTM_/, "google tag manager"],
  [/^CLARITY_/, "microsoft clarity"], [/^RECAPTCHA_/, "recaptcha"], [/^HCAPTCHA_/, "hcaptcha"],
];

/** フロントエンド向けの接頭辞（NEXT_PUBLIC_ など）を外してから照合する */
const PUBLIC_PREFIX = /^(NEXT_PUBLIC_|PUBLIC_|VITE_|REACT_APP_|NUXT_PUBLIC_|EXPO_PUBLIC_)/;

/** 設定ファイルの存在 → サービス・基盤名 */
const MARKER_FILES: [RegExp, string[]][] = [
  [/^vercel\.json$/, ["vercel"]],
  [/^wrangler\.(toml|json|jsonc)$/, ["cloudflare"]],
  [/^firebase\.json$/, ["firebase", "google cloud"]],
  [/^netlify\.toml$/, ["netlify"]],
  [/^cdk\.json$/, ["aws-cdk", "aws"]],
  [/^serverless\.ya?ml$/, ["serverless", "aws"]],
  [/^fly\.toml$/, ["fly.io"]],
  [/^render\.ya?ml$/, ["render"]],
  [/^\.sops\.yaml$/, ["sops"]],
  [/^\.pages\.ya?ml$/, ["pages cms"]],
  [/^mise\.toml$|^\.mise\.toml$/, ["mise"]],
  [/^\.tool-versions$/, ["asdf"]],
  [/^pnpm-lock\.yaml$/, ["pnpm", "npm"]],
  [/^yarn\.lock$/, ["yarn", "npm"]],
  [/^package-lock\.json$/, ["npm"]],
  [/^bun\.lockb?$/, ["bun"]],
  [/^turbo\.json$/, ["turborepo"]],
  [/^renovate\.json5?$/, ["renovate"]],
  [/^\.node-version$|^\.nvmrc$/, ["node.js"]],
  [/^deno\.jsonc?$/, ["deno"]],
  [/^uv\.lock$/, ["uv", "python"]],
  [/^poetry\.lock$/, ["poetry", "python"]],
  [/^Pipfile(\.lock)?$/, ["pipenv", "python"]],
  [/^\.python-version$/, ["python"]],
  [/^go\.mod$/, ["go"]],
  [/^Gemfile$/, ["ruby"]],
  [/^composer\.json$/, ["php"]],
];

/** Terraform provider のソース → サービス名 */
const TF_PROVIDERS: [RegExp, string[]][] = [
  [/^hashicorp\/aws$/, ["aws"]],
  [/^hashicorp\/(azurerm|azuread|azapi)$|^azure\//, ["azure"]],
  [/^hashicorp\/google(-beta)?$/, ["google cloud"]],
  [/^hashicorp\/tfe$/, ["hcp terraform"]],
  [/^hashicorp\/vault$/, ["vault"]],
  [/^hashicorp\/consul$/, ["consul"]],
];

/** GitHub Actions の所有者 → サービス名（その Action を使う＝そのサービスの認証情報を CI に渡している） */
const ACTION_OWNERS: [RegExp, string[]][] = [
  [/^aws-actions$/, ["aws"]],
  [/^azure$/, ["azure"]],
  [/^google-github-actions$/, ["google cloud"]],
  [/^cloudflare$/, ["cloudflare"]],
  [/^hashicorp$/, ["hashicorp", "terraform"]],
  [/^supabase$/, ["supabase"]],
  [/^(vercel|amondnet)$/, ["vercel"]],
  [/^docker$/, ["docker"]],
  [/^slackapi$/, ["slack"]],
  [/^datadog$/, ["datadog"]],
  [/^astral-sh$/, ["uv"]],
  [/^pnpm$/, ["pnpm"]],
  [/^anthropics$/, ["anthropic", "claude code"]],
  [/^openai$/, ["openai"]],
  [/^codecov$/, ["codecov"]],
];

/** ソースコード中のドメイン → サービス名（コードから直接呼んでいる外部サービス） */
const SERVICE_DOMAINS: [RegExp, string[]][] = [
  [/app\.terraform\.io/, ["hcp terraform", "hashicorp"]],
  [/\.logic\.azure\.com/, ["logic apps", "power automate", "azure"]],
  [/\.azurewebsites\.net|\.azure\.com\b|\.windows\.net/, ["azure"]],
  [/graph\.microsoft\.com|login\.microsoftonline\.com/, ["microsoft 365", "entra"]],
  [/sharepoint\.com|onedrive\.live\.com|1drv\.ms/, ["microsoft 365", "onedrive"]],
  [/hooks\.slack\.com|slack\.com\/api/, ["slack"]],
  [/api\.openai\.com/, ["openai"]],
  [/api\.anthropic\.com/, ["anthropic"]],
  [/\.supabase\.co\b/, ["supabase"]],
  [/\.workers\.dev|api\.cloudflare\.com/, ["cloudflare"]],
  [/api\.sendgrid\.com/, ["sendgrid"]],
  [/datadoghq\.(com|eu)/, ["datadog"]],
  [/\.sentry\.io/, ["sentry"]],
  [/\.amazonaws\.com/, ["aws"]],
  [/(?<!fonts|maps)\.googleapis\.com/, ["google cloud"]],
  [/maps\.googleapis\.com/, ["google maps"]],
  // 接続文字列から分かるデータベース
  [/\bmysql(\+\w+)?:\/\//, ["mysql"]],
  [/\bpostgres(ql)?(\+\w+)?:\/\//, ["postgresql"]],
  [/\bmongodb(\+srv)?:\/\//, ["mongodb"]],
  [/\brediss?:\/\//, ["redis"]],
  [/api\.stripe\.com/, ["stripe"]],
  [/googletagmanager\.com/, ["google tag manager"]],
  [/google-analytics\.com/, ["google analytics"]],
  [/clarity\.ms\b/, ["microsoft clarity"]],
  [/google\.com\/recaptcha|recaptcha\.net/, ["recaptcha"]],
];

/** ドメインを探すファイルの拡張子 */
const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rb", ".php", ".java", ".kt", ".cs",
  ".ps1", ".sh", ".yml", ".yaml", ".toml", ".json", ".tf", ".ini", ".cfg",
]);

/** Docker イメージ名 → 語 */
function imageTerms(image: string): string[] {
  if (!image || image.startsWith("$") || image === "scratch") return [];
  const noDigest = image.split("@")[0];
  const lastSeg = noDigest.split("/").pop() ?? noDigest;
  const name = lastSeg.split(":")[0].toLowerCase();
  if (!name || name.startsWith("$")) return [];
  const map: Record<string, string> = { node: "node.js", postgres: "postgresql", golang: "go" };
  return ["docker", map[name] ?? name];
}

function add(inv: Inventory, term: string, file: string) {
  const t = term.trim().toLowerCase();
  if (!t) return;
  if (!inv.has(t)) inv.set(t, new Set());
  inv.get(t)!.add(file);
}

function addPackage(inv: Inventory, name: string, file: string) {
  for (const [re, terms] of PACKAGE_SERVICES) if (re.test(name)) for (const t of terms) add(inv, t, file);
}

function addSecretName(inv: Inventory, name: string, file: string) {
  const n = name.toUpperCase();
  const bare = n.replace(PUBLIC_PREFIX, "");
  for (const [re, svc] of SECRET_PREFIXES) if (re.test(n) || re.test(bare)) add(inv, svc, file);
}

async function walk(root: string): Promise<string[]> {
  const out: string[] = [];
  async function rec(dir: string, depth: number) {
    if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        // .github は見るが、それ以外の隠しディレクトリと依存・成果物は見ない
        if (SKIP_DIRS.has(e.name) || (e.name.startsWith(".") && e.name !== ".github")) continue;
        await rec(p, depth + 1);
      } else if (e.isFile()) {
        out.push(p);
      }
    }
  }
  await rec(root, 0);
  return out;
}

async function readSmall(path: string): Promise<string | undefined> {
  try {
    if ((await stat(path)).size > MAX_FILE_BYTES) return undefined;
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

export async function buildInventory(root: string): Promise<Inventory> {
  const inv: Inventory = new Map();
  const files = await walk(root);
  for (const abs of files) {
    const rel = relative(root, abs).split("\\").join("/");
    const name = basename(abs);

    for (const [re, terms] of MARKER_FILES) if (re.test(name)) for (const t of terms) add(inv, t, rel);
    if (rel.startsWith("supabase/") && name === "config.toml") add(inv, "supabase", rel);

    const relevant =
      SOURCE_EXTS.has(extname(name)) || /^Dockerfile/.test(name) || /^\.env\.(example|sample|template)$/.test(name) || /^requirements.*\.txt$/.test(name);
    if (!relevant) continue;
    const text = await readSmall(abs);
    if (!text) continue;

    // コードから直接呼んでいる外部サービス
    for (const [re, terms] of SERVICE_DOMAINS) if (re.test(text)) for (const t of terms) add(inv, t, rel);

    if (name === "package.json") {
      try {
        const pkg = JSON.parse(text);
        for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
          for (const dep of Object.keys(pkg[field] ?? {})) addPackage(inv, dep, rel);
        }
        const pm = String(pkg.packageManager ?? "").split("@")[0];
        if (pm) add(inv, pm, rel);
        if (pkg.engines?.node) add(inv, "node.js", rel);
      } catch {
        /* 壊れた package.json は無視 */
      }
    } else if (/^requirements.*\.txt$/.test(name)) {
      for (const line of text.split(/\r?\n/)) {
        const m = line.trim().match(/^([A-Za-z0-9_.\-]+)/);
        if (m && !line.trim().startsWith("-")) addPackage(inv, m[1].toLowerCase(), rel);
      }
      add(inv, "python", rel);
    } else if (name === "pyproject.toml") {
      const block = text.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
      for (const m of block?.[1].matchAll(/["']([A-Za-z0-9_.\-]+)/g) ?? []) addPackage(inv, m[1].toLowerCase(), rel);
      const poetry = text.match(/\[tool\.poetry\.dependencies\]([\s\S]*?)(\n\[|$)/);
      for (const m of poetry?.[1].matchAll(/^([A-Za-z0-9_.\-]+)\s*=/gm) ?? []) addPackage(inv, m[1].toLowerCase(), rel);
      add(inv, "python", rel);
    } else if (rel.startsWith(".github/workflows/") && /\.ya?ml$/.test(name)) {
      add(inv, "github actions", rel);
      for (const m of text.matchAll(/uses:\s*["']?([^\s"'#]+)/g)) {
        const u = m[1];
        if (u.startsWith("./")) continue;
        if (u.startsWith("docker://")) {
          for (const t of imageTerms(u.slice("docker://".length))) add(inv, t, rel);
          continue;
        }
        const [owner, repo] = u.split("@")[0].split("/");
        if (!owner || !repo) continue;
        // 外部の Action そのもの（tj-actions のような Action の乗っ取りに備える）
        add(inv, `${owner}/${repo}`, rel);
        for (const [re, terms] of ACTION_OWNERS) if (re.test(owner)) for (const t of terms) add(inv, t, rel);
      }
      // CI に渡している認証情報と設定値
      for (const m of text.matchAll(/(?:secrets|vars)\.([A-Za-z0-9_]+)/g)) addSecretName(inv, m[1], rel);
    } else if (/^Dockerfile/.test(name)) {
      for (const m of text.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)) for (const t of imageTerms(m[1])) add(inv, t, rel);
    } else if (/^(docker-)?compose.*\.ya?ml$/.test(name)) {
      for (const m of text.matchAll(/^\s*image:\s*["']?([^\s"']+)/gm)) for (const t of imageTerms(m[1])) add(inv, t, rel);
    } else if (name.endsWith(".tf")) {
      add(inv, "terraform", rel);
      for (const m of text.matchAll(/source\s*=\s*"([a-z0-9\-]+\/[a-z0-9\-]+)"/g)) {
        const src = m[1];
        const [ns, prov] = src.split("/");
        let mapped = false;
        for (const [re, terms] of TF_PROVIDERS) {
          if (re.test(src)) {
            mapped = true;
            for (const t of terms) add(inv, t, rel);
          }
        }
        // hashicorp 以外の provider（cloudflare/cloudflare、vercel/vercel、datadog/datadog など）はサービス名そのもの
        if (!mapped && ns !== "hashicorp") add(inv, prov, rel);
        if (ns === "hashicorp") add(inv, "hashicorp", rel);
      }
      if (/\bcloud\s*\{|app\.terraform\.io|backend\s+"remote"/.test(text)) {
        add(inv, "hcp terraform", rel);
        add(inv, "hashicorp", rel);
      }
    } else if (/^\.?mise\.toml$/.test(name)) {
      for (const m of text.matchAll(/^\s*"?(?:npm:)?([a-z0-9@/._\-]+)"?\s*=/gm)) addPackage(inv, m[1], rel);
    } else if (/^\.env\.(example|sample|template)$/.test(name)) {
      for (const m of text.matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*=/gm)) addSecretName(inv, m[1], rel);
    }
  }
  return inv;
}

/** 根拠として外部に送る行から、トークンや署名らしき値を伏せる */
export function redact(line: string): string {
  return line
    .replace(/([?&](?:sig|signature|token|key|secret|code|api[-_]?key|access[-_]?token)=)[^&\s"'`]+/gi, "$1***")
    .replace(/((?:password|passwd|secret|token|api[-_]?key)["']?\s*[:=]\s*["']?)[^\s"',]+/gi, "$1***")
    .replace(/[A-Za-z0-9_\-+/]{32,}={0,2}/g, "***");
}

/** ある語の根拠として、ファイル内の該当行を集める（影響確認用。値は伏せる） */
export async function collectEvidence(
  root: string,
  inv: Inventory,
  term: string,
  maxFiles = 8,
  maxLinesPerFile = 4,
): Promise<{ file: string; lines: string[] }[]> {
  const files = [...(inv.get(term) ?? [])].slice(0, maxFiles);
  const needles = [term.toLowerCase(), ...term.toLowerCase().split(/[\s/]+/)].filter((n) => n.length >= 3);
  const out: { file: string; lines: string[] }[] = [];
  for (const f of files) {
    const text = await readSmall(join(root, f));
    const lines = (text ?? "")
      .split(/\r?\n/)
      .map((l, i) => ({ l, i }))
      .filter(({ l }) => needles.some((n) => l.toLowerCase().includes(n)))
      .slice(0, maxLinesPerFile)
      .map(({ l, i }) => `L${i + 1}: ${redact(l.trim()).slice(0, 200)}`);
    out.push({ file: f, lines });
  }
  return out;
}

/** Claude のプロンプトに載せる語（互換のため残す。現在は接頭辞付きの語を作らない） */
export function promptTerms(terms: string[]): string[] {
  return terms.filter((t) => !/^(npm|pip|go|rubygems|composer|actions):/.test(t));
}
