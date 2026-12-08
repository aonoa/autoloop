// The hub on this machine: its database, the view kept from the log, the rules file, and one way to apply an input.
// Importing this opens them all, which is why the checks that must survive a bad rules file import it late.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { HOME, RULES_FILE } from "./home.ts";
import { privateDirectory } from "./files.ts";
import { ruleHistory, skippedOf, stateOf as state, viewStatements } from "./state.ts";
import {
  addProject,
  listProjects,
  memberCwd,
  removeProject,
  validateMemberProject,
  validateProject,
} from "./projects.ts";
import { projectsOfMember, workerOwned } from "../kernel/rules.ts";
import { cardHash, digest, whose as keyHolder } from "../kernel/credentials.ts";
import { decide } from "../kernel/decide.ts";
import { InputError, NotFound } from "../kernel/errors.ts";
import { initialize, rows, statement, type Fact, type Row, type Table } from "../kernel/evolve.ts";
import * as query from "../kernel/query.ts";
import { commitLatest, openView } from "../kernel/store.ts";
import { parseRules as checkRules, RulesError } from "../protocol/rules.ts";

privateDirectory(HOME);
const masterKeyFile = join(HOME, "master.key");
if (!existsSync(masterKeyFile)) {
  writeFileSync(masterKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
}
const masterKey = readFileSync(masterKeyFile, "utf8").trim();
// An empty or cut-short key would still sign links, and card links derive from what channels see. Replacing it would
// void every link and token, so that is left to the owner.
if (!/^[A-Za-z0-9_-]{43}$/.test(masterKey)) {
  throw new Error(
    `${masterKeyFile} 坏了（应该是 43 个字符），中台不启动。从备份恢复这个文件；没有备份就删掉它，` +
      "重启会生成新的，但已经发出的卡片链接和正在跑的轮次会失效。",
  );
}
export const environment = {
  secret: masterKey,
  publicUrl: process.env.AGENT_AUTOLOOP_PUBLIC_URL ?? "",
};

export const db = new DatabaseSync(join(HOME, "hub.db"));
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
db.function("card_hash", { deterministic: true }, (id, at) => cardHash(environment, id, at));
initialize(db);

// Other processes must see either the old views or the new ones, never the gap between DROP and CREATE.
db.exec(`BEGIN IMMEDIATE; ${viewStatements.join(";")}; COMMIT`);

const CARD_HASH_INDEX =
  "CREATE INDEX IF NOT EXISTS projection_card_hash ON projections(card_hash(json_extract(data,'$.id'),json_extract(data,'$.created_at'))) WHERE collection='cards'";

// The persisted projection is expendable; the log alone rebuilds it, which an upgrade has to wait for. So only the files that
// decide what's stored count here, whole, since what they do is spread across helpers and constants. The views above are
// made anew at every start and need no rebuild.
const format = digest(
  ["../kernel/evolve.ts", "../kernel/credentials.ts"]
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n") +
    CARD_HASH_INDEX +
    digest(environment.secret),
);
let current = openView(db, format);
db.exec(CARD_HASH_INDEX);
// These indexes serve the host's read queries. SQLite can build them from an existing projection without replaying facts.
db.exec(`
  CREATE INDEX IF NOT EXISTS projection_run_history
    ON projections(collection, json_extract(data,'$.rule'), json_extract(data,'$.id'))
    WHERE collection='runs';
  CREATE INDEX IF NOT EXISTS projection_run_counts
    ON projections(collection, json_extract(data,'$.rule'), json_extract(data,'$.agent'), json_extract(data,'$.state'),
      json_extract(data,'$.attempts'), json_extract(data,'$.finished_at'), json_extract(data,'$.usage'))
    WHERE collection='runs';
  CREATE INDEX IF NOT EXISTS projection_run_spending
    ON projections(collection, json_extract(data,'$.finished_at'), json_extract(data,'$.claimed_at'),
      json_extract(data,'$.usage'))
    WHERE collection='runs';
`);

export const all = <T>(sql: string, params: SQLInputValue[] = []) =>
  db
    .prepare(sql)
    .all(...params)
    .map((row) => ({ ...row }) as T);

export const one = <T>(sql: string, params: SQLInputValue[] = []) => {
  const row = db.prepare(sql).get(...params);
  return row ? ({ ...row } as T) : undefined;
};

export function getView() {
  current = openView(db, format);
  return current;
}

type Listener = (type: string, facts: Fact[]) => void;
const listeners = new Set<Listener>();

export const onChange = (listener: Listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function execute(type: string, args: any[], now = Date.now()) {
  let facts: Fact[] = [];
  let value: any;
  current = commitLatest(db, format, (latest) => {
    ({ facts, value } = decide(latest, { type, args }, now, environment));
    return facts;
  });
  if (facts.length) for (const listener of listeners) listener(type, facts);
  return value;
}

/** What the dispatcher asked to create, still waiting for the host to write it. */
export const pendingCreations = () =>
  rows(getView(), "project_creations", { state: "pending" }).sort((a, b) => a.id - b.id);

/** Apply one proposed project, then tell the kernel the write succeeded or failed. The config write is the host's job. */
export function applyCreation(creation: Row, now = Date.now()) {
  if (creation.state !== "pending") return { applied: false };
  try {
    const result = addProject(
      validateProject({
        project: creation.project,
        description: creation.description,
        source: creation.source,
        ...(creation.event_type && { types: [creation.event_type] }),
        ...(creation.cwd && { cwd: creation.cwd }),
        ...(creation.agent && { agent: creation.agent }),
        ...(creation.worker && { worker: creation.worker }),
        ...(creation.subjects &&
          JSON.parse(creation.subjects).length && {
            subjects: JSON.parse(creation.subjects),
          }),
      }),
      RULES_FILE,
    );
    execute("projectCreationResult", [creation.id, "applied", null], now);
    reloadRules(RULES_FILE);
    execute("projectCreated", [creation.event_id, result.project], now);
    return { applied: true, project: result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    execute("projectCreationResult", [creation.id, "failed", message], now);
    execute("projectCreationFailed", [creation.event_id, message], now);
    return { applied: false, error: message };
  }
}

export const parseRules = (json: string, now = Date.now()) =>
  checkRules(json, now, Intl.DateTimeFormat().resolvedOptions().timeZone);
export let rules = query.configuration(current);

export function reloadRules(file = RULES_FILE): { problem?: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { problem: unreadable(file, error as NodeJS.ErrnoException) };
  }
  try {
    const next = parseRules(text);
    const differs = JSON.stringify(next) !== JSON.stringify(query.configuration(getView()));
    const reportedBroken = (card: Row) => card.key.startsWith("rules:") && card.state === "open";
    if (differs || rows(current, "cards", { state: "open" }).some(reportedBroken)) execute("rules", [next]);
    rules = next;
    return {};
  } catch (error) {
    if (error instanceof RulesError) return { problem: error.message };
    throw error;
  }
}

function unreadable(file: string, error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") return `找不到 ${file}，被删掉或移走了？放回去就会接着用`;
  if (error.code === "EACCES" || error.code === "EPERM") return `没有权限读 ${file}，改回能读的权限就会接着用`;
  return `读不到 ${file}：${error.code ?? error.message}`;
}

const initial = reloadRules();
if (!rules) throw new Error(initial.problem ?? "缺少规则");

let toldOf: string | undefined;

export function tick(now = Date.now()) {
  const { problem } = reloadRules();
  // A file still gone or still wrong is a problem at every tick, and an owner who closed the card has heard.
  if (problem && problem !== toldOf) execute("rulesError", [problem], now);
  toldOf = problem;
  execute("tick", [], now);
}

export function cardByToken(token: string) {
  const row = statement(
    db,
    "SELECT data FROM projections WHERE collection='cards' AND card_hash(json_extract(data,'$.id'),json_extract(data,'$.created_at'))=?",
  ).get(digest(token));
  return row ? (JSON.parse(String(row.data)) as Row) : undefined;
}

export const view = (card: Row, ref: string | null = null, links = false) =>
  query.cardView(card, environment, ref, links);
export const unrouted = (limit = 20) => query.unrouted(getView(), limit);
export const skipped = (rule: string, since: string, everything = false) => skippedOf(all, rule, since, everything);
export const runsOfRule = (rule: string, before?: number) => snapshot(() => ruleHistory(all, rules, rule, before));

/** Read in one snapshot: its seq is where the log stood for all of it, for a client to go on in /v1/stream from. */
export function stateOf(now = Date.now(), before?: number, viewer?: string) {
  return snapshot(() => {
    const latest = getView();
    return {
      seq: latest.seq,
      ...state(now, before, query.configuration(latest), { all, view, state: latest, unrouted }, viewer),
    };
  });
}

function snapshot<T>(read: () => T): T {
  db.exec("BEGIN");
  try {
    return read();
  } finally {
    db.exec("COMMIT");
  }
}

/** Project registration at the hub's own door: no model, no plugin, and only the owner's key reaches it. */
export function project(action: "add" | "remove" | "list", input?: unknown, viewer?: string) {
  try {
    const current = query.configuration(getView());
    if (action === "list") {
      const all = listProjects(RULES_FILE);
      if (!viewer) return all;
      const visible = projectsOfMember(current, viewer);
      return all.filter((project: { project: string }) => visible.has(project.project));
    }
    if (action === "remove") {
      if (viewer) {
        const access = current.projectAccess?.[String(input)];
        const rule = current.rules.find((rule) => rule.project === String(input));
        const worker = rule ? current.agents[rule.to]?.worker : undefined;
        if (!access || (access.owner !== viewer && !workerOwned(current, viewer, worker))) {
          throw new InputError(`项目「${String(input)}」不是你的`);
        }
      }
      const names = new Set(current.rules.filter((rule) => rule.project === String(input)).map((rule) => rule.name));
      const running = rows(getView(), "runs").some(
        (run) => names.has(run.rule) && ["queued", "claimed", "unknown"].includes(run.state),
      );
      if (running) throw new InputError(`项目「${String(input)}」还有排队或运行中的任务，等它结束再删`);
      const waiting = rows(getView(), "cards", { state: "open" }).some((card) => names.has(card.rule));
      if (waiting) throw new InputError(`项目「${String(input)}」还有未结卡片，先结案再删`);
      const result = removeProject(input, RULES_FILE);
      // Removing a rule is a configuration change too; make the next read and the next claim use it immediately.
      reloadRules(RULES_FILE);
      return result;
    }
    if (viewer) {
      const member = current.members?.[viewer];
      if (!member) throw new InputError(`没有成员：${viewer}`);
      if (!member.worker) throw new InputError("你没有自己的节点，不能新建项目");
      if (!workerOwned(current, viewer, member.worker)) {
        throw new InputError(`节点 ${member.worker} 没有共享给你`);
      }
      const mine = validateMemberProject(input);
      const identities = identitiesOf(current, member);
      if (!Object.keys(identities).length) throw new InputError("成员没有绑定任何入口身份，先配 identities");
      const source = member.source ?? Object.keys(identities).sort()[0];
      const agent = mine.agent ?? member.agent ?? agentsOn(current, member.worker)[0];
      if (!agent) throw new InputError(`节点 ${member.worker} 上没有可用的 Agent`);
      const parsed = {
        project: mine.project,
        description: mine.description,
        cwd: memberCwd(member.root, mine.cwd, mine.project),
        agent,
        worker: member.worker,
        source,
      };
      const result = addProject(parsed, RULES_FILE, { owner: viewer, member: { id: viewer, identities } });
      reloadRules(RULES_FILE);
      return result;
    }
    const parsed = validateProject(input);
    const result = addProject(parsed, RULES_FILE);
    // The rules file watcher will also see this write; applying it now makes the response true as soon as it returns.
    reloadRules(RULES_FILE);
    return result;
  } catch (error) {
    // Configuration mistakes are the caller's: answer 400 rather than turning them into a hub failure.
    if (error instanceof Error && !(error instanceof InputError)) throw new InputError(error.message);
    throw error;
  }
}

const agentsOn = (rules: { agents: Record<string, { worker: string }> }, worker: string) =>
  Object.entries(rules.agents)
    .filter(([, agent]) => agent.worker === worker)
    .map(([id]) => id);

/** What an Activity for one source may offer: its own reachable projects, with no cwd, agent or access. */
export function projectsForSource(source: string) {
  const current = query.configuration(getView());
  const seen = new Map<string, { project: string; description: string; rule: string }>();
  for (const rule of current.rules) {
    if (!rule.project || !("source" in rule.when || "sources" in rule.when)) continue;
    const sources = (rule.when as { source?: string; sources?: string[] }).sources ?? [
      (rule.when as { source?: string }).source ?? "",
    ];
    if (!sources.includes(source) || seen.has(rule.project)) continue;
    seen.set(rule.project, {
      project: rule.project,
      description: rule.description ?? "",
      rule: rule.name,
    });
  }
  return [...seen.values()].sort((a, b) => a.project.localeCompare(b.project));
}

/** The member's bound platform accounts, old flat `actors` included. */
function identitiesOf(
  rules: { sources: Record<string, unknown> },
  member: { identities?: Record<string, string[]>; source?: string; actors?: string[] },
) {
  const identities = Object.fromEntries(
    Object.entries(member.identities ?? {}).map(([source, actors]) => [source, [...actors]]),
  );
  if (member.actors?.length) {
    const source = member.source ?? (Object.keys(rules.sources).includes("qq") ? "qq" : "local");
    identities[source] = [...new Set([...(identities[source] ?? []), ...member.actors])];
  }
  return identities;
}

export type KeyKind = "source" | "worker" | "channel" | "owner" | "member";
export const keepKeyHash = (kind: KeyKind, name: string, hash: string, now = Date.now()) =>
  execute("key", [kind, name, hash], now);

export function addKey(kind: KeyKind, name: string, now = Date.now()) {
  const key = randomBytes(32).toString("base64url");
  keepKeyHash(kind, name, digest(key), now);
  return key;
}

export const listKeys = () =>
  all<{ kind: string; name: string; created_at: string }>("SELECT kind,name,created_at FROM keys ORDER BY kind,name");
export const whose = (kind: string, key: string) => keyHolder(getView(), kind, key);
export const logAfter = (after = 0, limit = -1) =>
  db
    .prepare("SELECT fact FROM facts WHERE seq > ? ORDER BY seq LIMIT ?")
    .all(after, limit)
    .map((row) => query.safeFact(JSON.parse(String(row.fact))));

/** The part of the log that explains one run: its events, cards and receipts, and the rules it ran under. */
export function why(id: number) {
  const latest = getView();
  if (!latest.get("runs", id)) throw new NotFound("没有这一轮");
  const events = query.eventsOf(latest, id).map((event) => event.id);
  const cards = [...rows(latest, "cards", { run_id: id }), ...rows(latest, "cards", { answer_event: events })];
  const sequences = new Set<number>();
  const include = (table: Table, key: string | number) => {
    for (const row of statement(db, "SELECT seq FROM projection_refs WHERE collection=? AND key=?").all(
      table,
      String(key),
    ))
      sequences.add(Number(row.seq));
  };
  include("runs", id);
  const read = (seq: number): Fact =>
    JSON.parse(String(statement(db, "SELECT fact FROM facts WHERE seq=?").get(seq)!.fact));
  for (const seq of [...sequences])
    for (const change of read(seq).changes)
      if (change.table === "runs" && change.key === String(id) && change.row?.rules_version)
        sequences.add(change.row.rules_version);
  for (const event of events) include("events", event);
  for (const card of cards) include("cards", card.id);
  return [...sequences].sort((a, b) => a - b).map((seq) => query.safeFact(read(seq)));
}
