// `agent-autoloop usage`: what each round cost, for a person deciding where the tokens go. It reads the same per-run usage
// that `status` totals and every receipt can carry and asks the hub for nothing new. A round that reported nothing is said
// to have reported nothing, never shown as zero; each figure left out is counted on its own.
import type { Hub } from "../protocol/client.ts";
import type { Usage } from "../protocol/validate.ts";
import { findRuns } from "./runs.ts";
import { clockFor, width } from "./status.ts";

type History = Pick<Hub, "state" | "ruleRuns" | "why">;
export type UsageRun = {
  id: number;
  rule: string;
  state: string;
  attempts: number;
  finishedAt?: string | null;
  usage?: Usage | null;
};
const FIELDS = ["input", "output", "cached", "cost"] as const;
type Field = (typeof FIELDS)[number];
const LABELS: Record<Field, string> = { input: "输入", output: "输出", cached: "缓存", cost: "费用" };

const count = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
const tokens = (value: number) => count.format(value).replace(/(万|亿)/, " $1");
const dollars = (amount: number) => (amount > 0 && amount < 0.01 ? "<$0.01" : `$${amount.toFixed(2)}`);
const pad = (text: string, to: number) => text + " ".repeat(Math.max(0, to - width(text)));
function stylesFor(color: boolean) {
  const sgr = (code: string) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { dim: sgr("2"), yellow: sgr("33") };
}

/** What a set of rounds reported, and how many of them left each figure out. */
export function usageTotals(runs: UsageRun[]) {
  const total: Record<Field, number> = { input: 0, output: 0, cached: 0, cost: 0 };
  const missing: Record<Field, number> = { input: 0, output: 0, cached: 0, cost: 0 };
  for (const run of runs) {
    for (const field of FIELDS) {
      const value = run.usage?.[field];
      if (typeof value === "number" && Number.isFinite(value)) total[field] += value;
      else missing[field]++;
    }
  }
  return { rounds: runs.length, total, missing };
}

/** The same figures for one round, with what it didn't report named rather than counted as zero. */
export function usageFigures(usage: Usage | null | undefined): string | null {
  if (!usage || FIELDS.every((field) => usage[field] === undefined)) return null;
  return FIELDS.map((field) => {
    const value = usage[field];
    if (value === undefined) return `${LABELS[field]} 未上报`;
    return `${LABELS[field]} ${field === "cost" ? dollars(value) : tokens(value)}`;
  }).join(" · ");
}

/** One line per round, with the figures under it so the rule and the numbers both stay readable. */
export function usageRows(
  runs: UsageRun[],
  { color, columns, timezone }: { color: boolean; columns?: number; timezone: string },
) {
  const room = Math.min(columns || 100, 120);
  const { dim, yellow } = stylesFor(color);
  const { when } = clockFor({ now: new Date().toISOString(), timezone });
  const ended = runs.map((run) => (run.finishedAt ? when(run.finishedAt) : ""));
  const timeRoom = Math.max(0, ...ended.map(width));
  const idRoom = Math.max(0, ...runs.map((run) => width(`#${run.id}`)));
  return runs
    .map((run, index) => {
      const head = `  ${dim(pad(ended[index], timeRoom))} ${dim(pad(`#${run.id}`, idRoom))} ${run.rule}`;
      const figures = usageFigures(run.usage);
      return `${head}\n${" ".repeat(Math.min(room - 4, 22))}${figures ?? yellow("用量没上报")}`;
    })
    .join("\n");
}

export function usageText(
  runs: UsageRun[],
  { timezone, color, columns }: { timezone: string; color: boolean; columns?: number },
) {
  if (!runs.length) return "还没有可统计的轮次。";
  const totals = usageTotals(runs);
  const figure = (field: Field) => {
    if (totals.missing[field] === totals.rounds) return `${LABELS[field]} 未上报`;
    const value = field === "cost" ? dollars(totals.total[field]) : tokens(totals.total[field]);
    return `${LABELS[field]} ${value}${totals.missing[field] ? `（${totals.missing[field]} 轮没上报）` : ""}`;
  };
  return [
    `${totals.rounds} 轮合计 · ${FIELDS.map(figure).join(" · ")}`,
    "",
    usageRows(runs, { color, columns, timezone }),
    "",
    "缓存读取含在输入里；费用按美元。未上报的字段保持缺省，不当成零。",
    "细节：agent-autoloop why <第几轮>",
  ].join("\n");
}

/** The rounds asked for: one named run, or the newest finished ones, optionally from one rule. */
export async function usageReport(
  owner: History,
  { run, limit, rule }: { run?: number; limit: number; rule?: string },
): Promise<{ timezone: string; rounds: UsageRun[] }> {
  if (run !== undefined) {
    const [facts, state] = await Promise.all([owner.why(run), owner.state()]);
    const found = fromWhy(run, facts);
    if (!found) throw new Error(`没有第 ${run} 轮`);
    return { timezone: state.timezone, rounds: [found] };
  }
  const found = await findRuns(owner.state, { rule, want: limit });
  return { timezone: found.state.timezone, rounds: found.runs };
}

function fromWhy(id: number, facts: Awaited<ReturnType<Hub["why"]>>): UsageRun | undefined {
  let seen: UsageRun | undefined;
  for (const fact of facts) {
    for (const { table, row } of fact.changes) {
      if (table !== "runs" || !row || Number(row.id) !== id) continue;
      seen = {
        id,
        rule: String(row.rule),
        state: String(row.state),
        attempts: Number(row.attempts ?? 0),
        finishedAt: row.finished_at as string | null,
        usage: row.usage ? JSON.parse(String(row.usage)) : null,
      };
    }
  }
  return seen;
}

/** What `--json` prints: the totals and each round exactly as the hub reported them. */
export function usageJson(report: { timezone: string; rounds: UsageRun[] }) {
  const { rounds, total, missing } = usageTotals(report.rounds);
  return { timezone: report.timezone, totals: { rounds, ...total, missing }, rounds: report.rounds };
}
