// rules.json: the sources that may send events, the agents that do the work, the channels that reach the owner, the
// rules between them and, only to be shown, the scheduled tasks that run elsewhere. A mistake is caught here with a
// message saying where: at start it stops the hub, later it leaves the old rules running and the owner is told.
import { nextRun, parseCron } from "../kernel/cron.ts";
import { SCHEDULE, type Rule, type Rules } from "../kernel/rules.ts";

export class RulesError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`rules.json 有问题：\n${issues.join("\n")}`);
    this.issues = issues;
  }
}

const ACCESS = ["read", "edit", "full"];
const ACCEPT = ["off", "gate", "assess"];
const ADMISSION = ["named", "any"];
const STYLES = ["im", "async"];
const TELLS = ["always", "needed", "never"];
const ID = /^[a-z][a-z0-9-]*$/;
const TYPE_PATTERN = /^(\*|[a-z][a-z0-9_.-]{0,63}(\.\*)?)$/;
const ASK_FIRST = ["删数据", "停服", "花钱", "对外发消息", "改产品方向", "新建或轮换密钥", "修改权限"];
const NOT_EMPTY = "不能为空";
const ID_WORDS = "只能用小写字母、数字和 -";

type Check = (value: unknown) => boolean;
type Field = [name: string, check: Check, problem: string, optional?: boolean];

const isText: Check = (value) => typeof value === "string" && value.trim() !== "";
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isWords: Check = (value) => Array.isArray(value) && value.every(isText);
const isSomeWords: Check = (value) => isWords(value) && (value as string[]).length > 0;
const isId: Check = (value) => typeof value === "string" && ID.test(value);
const isCount: Check = (value) => Number.isInteger(value) && (value as number) > 0;
const isTypes: Check = (value) => isSomeWords(value) && (value as string[]).every((type) => TYPE_PATTERN.test(type));
const SUBJECT_PATTERN = /^[A-Za-z0-9#._:/@-]{1,300}\*?$/;
const isSubjects: Check = (value) =>
  isSomeWords(value) && (value as string[]).every((subject) => SUBJECT_PATTERN.test(subject));
const MATTER_PATTERN = /^[A-Za-z0-9#._:/@-]{1,300}$/;
const isMatter: Check = (value) => typeof value === "string" && MATTER_PATTERN.test(value);
const isActors: Check = isWords;
const isSources: Check = (value) => isSomeWords(value) && (value as string[]).every((source) => source !== SCHEDULE);
const isCron: Check = (value) => typeof value === "string" && parseCron(value) !== null;
// One word, as a client may name a session after the first word of its first message. It leads the prompt, which goes to
// the Agent's command line as an argument: started with a subject from outside it could be read as an option or command.
const isTitle: Check = (value) =>
  typeof value === "string" &&
  /^[\p{L}\p{N}]\S*$/u.test(value) &&
  !/[{}]/.test(value.replaceAll("{id}", "").replaceAll("{subject}", ""));
const isFolder: Check = (value) =>
  typeof value === "string" && /^(~[/\\]|\/|[a-z]:[/\\]|\\\\[^\\]+\\[^\\]+)/i.test(value);
const FOLDER = "要是绝对目录（如 ~/code、/srv/app、C:\\code 或 \\\\服务器\\共享目录）";
const MEMBER_ID = /^[a-z][a-z0-9-]*$/;

function isKeyOf(table: object): Check {
  return (value) => typeof value === "string" && value in table;
}

function isConfidence(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isZone(zone: unknown) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone as string });
    return isText(zone);
  } catch {
    return false;
  }
}

function checkMembers(issues: string[], rules: Rules) {
  const claimed = new Map<string, string>();
  for (const [id, member] of Object.entries(rules.members ?? {})) {
    if (!MEMBER_ID.test(id)) issues.push(`成员「${id}」的编号${ID_WORDS}`);
    checkFields(issues, `成员「${id}」`, member, [
      ["name", isText, NOT_EMPTY],
      ["role", (value) => value === "admin", '只能是 "admin"', true],
      ["worker", isId, ID_WORDS, true],
      ["source", isId, ID_WORDS, true],
      ["identities", isObject, "要是一个对象", true],
      ["actors", isWords, "要是身份的列表", true],
      ["root", isFolder, FOLDER, true],
      ["agent", isText, NOT_EMPTY, true],
    ]);
    if (!isObject(member)) continue;
    for (const [source, actors] of Object.entries(member.identities ?? {})) {
      if (!Object.hasOwn(rules.sources, source)) issues.push(`成员「${id}」的身份来源不是已登记的来源：${source}`);
      if (!isSomeWords(actors)) {
        issues.push(`成员「${id}」在来源 ${source} 的身份要是非空文字列表`);
        continue;
      }
      for (const actor of actors as string[]) {
        const name = `${source}:${actor}`;
        const owner = claimed.get(name);
        if (owner && owner !== id) issues.push(`身份 ${name} 同时绑给了成员「${owner}」和「${id}」`);
        else claimed.set(name, id);
      }
    }
    for (const actor of member.actors ?? []) {
      const source = member.source;
      if (!source) continue;
      const name = `${source}:${actor}`;
      const owner = claimed.get(name);
      if (owner && owner !== id) issues.push(`身份 ${name} 同时绑给了成员「${owner}」和「${id}」`);
      else claimed.set(name, id);
    }
    if (member.source !== undefined && !Object.hasOwn(rules.sources, member.source)) {
      issues.push(`成员「${id}」的 source 不是已登记的来源：${member.source}`);
    }
    if (member.agent !== undefined && !Object.hasOwn(rules.agents, member.agent)) {
      issues.push(`成员「${id}」的 agent 不是已登记的 Agent：${member.agent}`);
    }
    if (
      member.agent !== undefined &&
      member.worker !== undefined &&
      isObject(rules.agents[member.agent]) &&
      rules.agents[member.agent].worker !== member.worker
    ) {
      issues.push(`成员「${id}」的 agent 不在自己的节点 ${member.worker} 上`);
    }
  }
  const projects = new Set(
    rules.rules
      .filter(isObject)
      .map((rule) => rule.project as string | undefined)
      .filter(Boolean),
  );
  for (const [project, access] of Object.entries(rules.projectAccess ?? {})) {
    checkFields(issues, `项目「${project}」的 projectAccess `, access, [
      ["owner", isText, NOT_EMPTY],
      ["members", isWords, "要是成员编号的列表", true],
    ]);
    if (!isObject(access)) continue;
    if (access.owner !== "owner" && !Object.hasOwn(rules.members ?? {}, access.owner)) {
      issues.push(`项目「${project}」的 owner 不是 owner 或已登记成员：${access.owner}`);
    }
    for (const member of access.members ?? []) {
      if (!Object.hasOwn(rules.members ?? {}, member))
        issues.push(`项目「${project}」的 members 不是已登记成员：${member}`);
    }
    if (!projects.has(project)) issues.push(`projectAccess 里的项目没有对应规则：${project}`);
  }
  if (rules.projectAccess) {
    for (const project of projects) {
      if (!Object.hasOwn(rules.projectAccess, project!)) issues.push(`项目「${project}」没有在 projectAccess 里登记`);
    }
  }
  for (const [worker, access] of Object.entries(rules.workerAccess ?? {})) {
    checkFields(issues, `节点「${worker}」的 workerAccess `, access, [
      ["owner", isText, NOT_EMPTY],
      ["members", isWords, "要是成员编号的列表", true],
    ]);
    if (!isObject(access)) continue;
    if (access.owner !== "owner" && !Object.hasOwn(rules.members ?? {}, access.owner)) {
      issues.push(`节点「${worker}」的 owner 不是 owner 或已登记成员：${access.owner}`);
    }
    for (const member of access.members ?? []) {
      if (!Object.hasOwn(rules.members ?? {}, member))
        issues.push(`节点「${worker}」的 members 不是已登记成员：${member}`);
    }
  }
}

/** Each field present and well formed, and no others: a misspelt field would otherwise be silently ignored. */
function checkFields(issues: string[], where: string, value: unknown, spec: Field[]) {
  if (!isObject(value)) return void issues.push(`${where}要是一个对象`);
  for (const [name, check, problem, optional] of spec) {
    if (!(name in value)) {
      if (!optional) issues.push(`${where}缺少 ${name}`);
    } else if (!check(value[name])) issues.push(`${where}的 ${name} ${problem}`);
  }
  for (const name of Object.keys(value)) {
    if (!spec.some(([known]) => known === name)) issues.push(`${where}有不认识的字段 ${name}`);
  }
}

const nameOf = (entry: unknown) => (isObject(entry) && typeof entry.name === "string" ? entry.name : "");

function checkRule(issues: string[], rules: Rules, rule: Rule, names: Set<string>, now: number) {
  const name = nameOf(rule);
  if (names.has(name)) issues.push(`规则名「${name}」重复了`);
  names.add(name);
  const where = `规则「${name}」`;
  const when = isObject(rule) ? rule.when : undefined;
  checkFields(issues, where, rule, [
    ["name", isText, NOT_EMPTY],
    ["when", isObject, "要是一个对象"],
    ["to", isKeyOf(rules.agents), `不是已登记的 Agent：${isObject(rule) ? rule.to : ""}`],
    ["cwd", isFolder, FOLDER, true],
    ["skill", isText, NOT_EMPTY, true],
    ["prompt", isText, NOT_EMPTY, true],
    ["title", isTitle, "要是字母或数字开头、不含空白的一个词，占位符只能用 {id}、{subject}", true],
    ["matter", isMatter, "只能写字母、数字和 # . _ : / @ -，用来标出不同来源的同一件事", true],
    ["actors", isActors, "要是身份列表，每一项对应来源里的 actor", true],
    ["tags", isWords, "要是文字的列表", true],
    ["group", isText, NOT_EMPTY, true],
    ["project", isText, NOT_EMPTY, true],
    ["description", isText, NOT_EMPTY, true],
    ["aliases", isSubjects, "要是对象列表，每一项精确匹配或以 * 结尾", true],
    ["parallel", isCount, "要是正整数", true],
    ["maxActive", isCount, "要是正整数", true],
    ["resume", (value) => typeof value === "boolean", "只能是 true 或 false", true],
    ["speculate", (value) => typeof value === "boolean", "只能是 true 或 false", true],
    ["tell", (value) => TELLS.includes(value as string), `只能是 ${TELLS.join("、")}`, true],
    ["emits", isObject, "要是一个对象", true],
    ["channels", isSomeWords, "要是通道编号的列表", true],
  ]);
  if (isObject(when) && ("source" in when || "sources" in when)) {
    if ("source" in when && "sources" in when) issues.push(`${where}的 when 不能同时写 source 和 sources`);
    checkFields(issues, `${where}的 when `, when, [
      ["source", isKeyOf(rules.sources), `不是已登记的来源：${(when as { source?: string }).source}`, true],
      ["sources", isSources, "要是已登记来源的列表", true],
      ["types", isTypes, "要是事件类型的列表，可以用 x.* 或 *"],
      ["subjects", isSubjects, "要是 subject 的列表，可以用前缀加 *", true],
      ["actors", isActors, "要是身份列表，每一项对应来源里的 actor", true],
      ["members", isWords, "要是成员编号的列表", true],
    ]);
    if (!("source" in when) && !("sources" in when)) issues.push(`${where}的 when 缺少 source 或 sources`);
    for (const source of (when.sources as string[] | undefined) ?? []) {
      if (!Object.hasOwn(rules.sources, source)) issues.push(`${where}的 sources 不是已登记的来源：${source}`);
    }
    for (const member of (when as { members?: string[] }).members ?? []) {
      if (!Object.hasOwn(rules.members ?? {}, member)) issues.push(`${where}的 members 不是已登记的成员：${member}`);
    }
  } else if (isObject(when)) {
    if (isCron(when.cron) && nextRun(parseCron(when.cron as string)!, now, rules.timezone) === null) {
      issues.push(`${where}的定时永远不会到来：${when.cron}`);
    }
    checkFields(issues, `${where}的 when `, when, [["cron", isCron, "不是有效的 cron"]]);
  }
  if (!isObject(rule)) return;
  // A plain command needs no words: a script that polls something is an agent too.
  if (!rule.skill && !rule.prompt && rules.agents[rule.to]?.use !== "command") {
    issues.push(`${where}的 skill 和 prompt 至少写一个`);
  }
  if (isObject(rule.emits)) {
    const emittable: Check = (value) => value !== SCHEDULE && isKeyOf(rules.sources)(value);
    checkFields(issues, `${where}的 emits `, rule.emits, [
      ["source", emittable, `不是已登记的来源：${rule.emits.source}`],
      ["types", isTypes, "要是事件类型的列表"],
    ]);
  }
  for (const channel of isSomeWords(rule.channels) ? (rule.channels as string[]) : []) {
    if (!Object.hasOwn(rules.channels, channel)) issues.push(`${where}的 channels 不是已登记的通道：${channel}`);
  }
  // A project is a shorthand: it names the group and, when the rule names no folder, keeps work under it.
  if (rule.project !== undefined) {
    if (typeof rule.project !== "string" || !/^[A-Za-z0-9._-]+$/.test(rule.project)) {
      issues.push(`${where}的 project 只能用字母、数字和 . _ -`);
    }
    rule.group ??= rule.project;
    if (rule.cwd === undefined) rule.cwd = `~/${rule.project}`;
  }
  // A rule still needs a folder: either its own, or one the project derives.
  if (rule.cwd === undefined) issues.push(`${where}缺少 cwd（也可以写 project，用它派生目录）`);
  rule.group ??= rule.name;
  rule.tell ??= "needed";
}

export function parseRules(json: string, now: number, timezone: string): Rules {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new RulesError([`不是 JSON：${(error as Error).message}`]);
  }
  const issues: string[] = [];
  checkFields(issues, "rules.json ", parsed, [
    ["timezone", isZone, "不是有效的时区", true],
    ["askFirst", isWords, "要是文字的列表", true],
    ["policy", isObject, "要是一个对象", true],
    ["members", isObject, "要是一个对象", true],
    ["projectAccess", isObject, "要是一个对象", true],
    ["workerAccess", isObject, "要是一个对象", true],
    ["sources", isObject, "要是一个对象"],
    ["agents", isObject, "要是一个对象"],
    ["channels", isObject, "要是一个对象", true],
    ["defaultChannels", isSomeWords, "要是通道编号的列表", true],
    ["rules", Array.isArray, "要是一个列表"],
    ["elsewhere", Array.isArray, "要是一个列表", true],
  ]);
  if (issues.length) throw new RulesError(issues);
  const rules = parsed as Rules;
  rules.timezone ??= timezone;
  rules.askFirst ??= ASK_FIRST;
  rules.channels ??= {};
  rules.elsewhere ??= [];
  rules.members ??= {};
  rules.workerAccess ??= {};
  if (isObject(parsed) && parsed.policy !== undefined) {
    checkFields(issues, "rules.json 的 policy ", parsed.policy, [
      ["accept", (value) => ACCEPT.includes(value as string), `只能是 ${ACCEPT.join("、")}`, true],
      ["assessor", isText, NOT_EMPTY, true],
      ["fanout", (value) => typeof value === "boolean", "要是 true 或 false", true],
      ["dispatch", isObject, "要是一个对象", true],
    ]);
    const policy = parsed.policy as { accept?: string; assessor?: string; dispatch?: unknown };
    if ((policy.accept ?? "off") === "assess" && policy.assessor === undefined) {
      issues.push("rules.json 的 policy 写了 accept: assess，还要写 assessor：用哪个 Agent 研判");
    }
    if (policy.assessor !== undefined && !Object.hasOwn(rules.agents, policy.assessor)) {
      issues.push(`rules.json 的 policy 里的 assessor 不是已登记的 Agent：${policy.assessor}`);
    }
    if (policy.assessor !== undefined && (policy.accept ?? "off") !== "assess") {
      issues.push("rules.json 的 policy 写了 assessor，就要把 accept 写成 assess");
    }
    if (isObject(policy.dispatch)) {
      checkFields(issues, "rules.json 的 policy.dispatch ", policy.dispatch, [
        ["agent", isText, NOT_EMPTY],
        ["minConfidence", isConfidence, "要是 0 到 1 之间的数", true],
        ["create", (value) => typeof value === "boolean", "要是 true 或 false", true],
        ["workers", isWords, "要是节点编号的列表", true],
      ]);
      const dispatch = policy.dispatch as {
        agent?: string;
        minConfidence?: number;
        create?: boolean;
        workers?: string[];
      };
      if (dispatch.agent !== undefined && !Object.hasOwn(rules.agents, dispatch.agent)) {
        issues.push(`rules.json 的 policy.dispatch.agent 不是已登记的 Agent：${dispatch.agent}`);
      }
      if (dispatch.minConfidence !== undefined && dispatch.minConfidence > 1) {
        issues.push("rules.json 的 policy.dispatch.minConfidence 要在 0 到 1 之间");
      }
      const known = new Set(Object.values(rules.agents).map((agent) => agent.worker));
      for (const worker of dispatch.workers ?? []) {
        if (!known.has(worker)) issues.push(`rules.json 的 policy.dispatch.workers 不是已登记的节点：${worker}`);
      }
    }
    // `accept` is the gate's switch; `fanout` alone must not turn it on.
    rules.policy!.accept ??= "off";
  }
  if (SCHEDULE in rules.sources) issues.push(`来源 ${SCHEDULE} 是保留的，定时用规则的 cron`);
  for (const [id, source] of Object.entries(rules.sources)) {
    if (!ID.test(id)) issues.push(`来源的编号${ID_WORDS}：${id}`);
    checkFields(issues, `来源 ${id} `, source, [
      ["name", isText, NOT_EMPTY],
      ["adapter", isId, ID_WORDS, true],
      ["policy", isObject, "要是一个对象", true],
    ]);
    if (isObject(source) && source.policy !== undefined) {
      checkFields(issues, `来源 ${id} 的 policy `, source.policy, [
        ["allowlist", isWords, "要是身份的列表", true],
        ["admission", (value) => ADMISSION.includes(value as string), `只能是 ${ADMISSION.join("、")}`, true],
        ["bots", isWords, "要是身份的列表", true],
      ]);
    }
  }
  rules.sources[SCHEDULE] = { name: "定时" };
  for (const [id, channel] of Object.entries(rules.channels)) {
    if (!ID.test(id)) issues.push(`通道的编号${ID_WORDS}：${id}`);
    checkFields(issues, `通道 ${id} `, channel, [
      ["name", isText, NOT_EMPTY],
      ["answerers", isWords, "要是文字的列表", true],
      ["links", (value) => typeof value === "boolean", "要是 true 或 false", true],
      ["style", (value) => STYLES.includes(value as string), `只能是 ${STYLES.join("、")}`, true],
      ["sources", isSources, "要是已登记来源的列表", true],
    ]);
    if (isObject(channel)) {
      for (const source of (channel.sources as string[] | undefined) ?? []) {
        if (!Object.hasOwn(rules.sources, source)) issues.push(`通道 ${id} 的 sources 不是已登记的来源：${source}`);
      }
    }
  }
  for (const channel of rules.defaultChannels ?? []) {
    if (!Object.hasOwn(rules.channels, channel))
      issues.push(`rules.json 的 defaultChannels 不是已登记的通道：${channel}`);
  }
  for (const [id, agent] of Object.entries(rules.agents)) {
    if (!ID.test(id)) issues.push(`Agent 的编号${ID_WORDS}：${id}`);
    checkFields(issues, `Agent ${id} `, agent, [
      ["name", isText, NOT_EMPTY],
      ["worker", isId, ID_WORDS],
      ["use", isId, ID_WORDS],
      ["model", isText, NOT_EMPTY, true],
      ["effort", isText, NOT_EMPTY, true],
      ["tier", isText, NOT_EMPTY, true],
      ["access", (value) => ACCESS.includes(value as string), `只能是 ${ACCESS.join("、")}`, true],
      ["command", isSomeWords, "要是命令行的列表", !isObject(agent) || agent.use !== "command"],
      ["program", isText, "要是一个程序的路径", true],
      ["timeout", isCount, "要是正整数（分钟）", true],
      ["maxActive", isCount, "要是正整数", true],
    ]);
    if (isObject(agent)) agent.access ??= "edit";
  }
  const names = new Set<string>();
  for (const rule of rules.rules) checkRule(issues, rules, rule, names, now);
  checkMembers(issues, rules);
  if (issues.length) throw new RulesError(issues);
  const limits = new Map<string, number | undefined>();
  for (const { group, parallel } of rules.rules) {
    if (limits.has(group) && limits.get(group) !== parallel) issues.push(`组「${group}」里的规则 parallel 要一致`);
    limits.set(group, parallel);
  }
  for (const task of rules.elsewhere) {
    const name = nameOf(task);
    if (names.has(name)) issues.push(`定时任务「${name}」和别的规则或定时任务重名`);
    names.add(name);
    checkFields(issues, `定时任务「${name}」`, task, [
      ["name", isText, NOT_EMPTY],
      ["source", isKeyOf(rules.sources), "不是已登记的来源"],
      ["to", isKeyOf(rules.agents), "不是已登记的 Agent"],
      ["cron", isCron, "不是有效的 cron"],
      ["where", isText, NOT_EMPTY],
      ["model", isText, NOT_EMPTY, true],
      ["effort", isText, NOT_EMPTY, true],
      ["cwd", isFolder, FOLDER, true],
      ["skill", isText, NOT_EMPTY, true],
      ["prompt", isText, NOT_EMPTY, true],
    ]);
    if (!isObject(task)) continue;
    // Its answers go on like a round of a rule, so they need what a rule needs.
    const words = task.skill !== undefined || task.prompt !== undefined;
    if (words && task.cwd === undefined) issues.push(`定时任务「${name}」写了回答后照什么做，还要写 cwd：在哪接着做`);
    if (task.cwd !== undefined && !words && rules.agents[task.to]?.use !== "command") {
      issues.push(`定时任务「${name}」写了 cwd，skill 和 prompt 至少写一个：回答后照什么做`);
    }
  }
  if (issues.length) throw new RulesError(issues);
  return rules;
}
