// Two ways to be a member: owning a device lets you create and remove projects on it; owning no device leaves only the
// projects shared with you. Failure cases: a member writes a source or subject it does not own, escapes its root, lands
// on a shared-but-not-owned device, or deletes a running project.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";

const home = setup("member-projects");
const base = JSON.parse(readFileSync(join(import.meta.dirname, "rules.fixture.json"), "utf8"));
base.sources.qq = { name: "QQ" };
base.channels.insoulforge = { name: "QQ 机器人", sources: ["qq"] };
base.agents = {
  ...base.agents,
  alice: { name: "Alice 的 Codex", worker: "alice-pc", use: "codex", access: "full" },
};
base.members = {
  alice: {
    name: "Alice",
    worker: "alice-pc",
    actors: ["10001"],
    root: "/home/alice/work",
    agent: "alice",
  },
  bob: { name: "Bob", actors: ["10002"] },
};
base.projectAccess = { ops: { owner: "owner", members: ["bob"] } };
base.workerAccess = {
  "alice-pc": { owner: "alice", members: [] },
  w1: { owner: "owner", members: [] },
};
base.rules.push({
  name: "共享运维",
  when: { source: "qq", types: ["qq.task"], actors: ["10002"] },
  to: "a1",
  project: "ops",
  cwd: "~/ops",
  prompt: "处理。",
});
const rulesFile = join(home, "rules.json");
writeFileSync(rulesFile, JSON.stringify(base, null, 2));
process.env.AGENT_AUTOLOOP_RULES = rulesFile;
mkdirSync(join(home, "activity"));
const activity = join(home, "activity", "activity.json");
writeFileSync(activity, JSON.stringify({ allow: { private: ["10001"], groups: [] }, projects: {} }, null, 2));
process.env.AGENT_AUTOLOOP_ACTIVITY_CONFIG = activity;

const hub = await import("./hub.ts");
const alice = hub.addKey("member", "alice");
const bob = hub.addKey("member", "bob");
const reader = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("a member with a device creates a project it owns, with the source derived on the server", () => {
  const made = hub.project("add", { project: "alice-notes", description: "资料整理" }, "alice") as any;
  assert.equal(made.project, "alice-notes");
  assert.equal(made.worker, "alice-pc");
  assert.equal(made.cwd, "/home/alice/work/alice-notes");
  const rules = reader(rulesFile);
  const rule = rules.rules.find((one: any) => one.project === "alice-notes");
  assert.deepEqual(rule.when, {
    source: "qq",
    types: ["qq.task", "card.answered"],
    subjects: ["qq-private-10001/alice-notes*"],
    members: ["alice"],
  });
  assert.deepEqual(rules.projectAccess["alice-notes"], { owner: "alice", members: [] });
  assert.deepEqual(rules.projectAccess.ops, { owner: "owner", members: ["bob"] }, "existing access is kept");
});

test("a member bound to QQ and WeChat creates one project rule that takes both entries", () => {
  const current = reader(rulesFile);
  current.sources.wechat = { name: "微信" };
  current.channels["insoulforge-wechat"] = { name: "微信机器人", sources: ["wechat"] };
  current.members.alice.identities = { qq: ["10001"], wechat: ["wx-alice"] };
  writeFileSync(rulesFile, JSON.stringify(current, null, 2));
  assert.deepEqual(hub.reloadRules(rulesFile), {});
  hub.project("add", { project: "alice-both", description: "两个入口" }, "alice");
  const rules = reader(rulesFile);
  const rule = rules.rules.find((one: any) => one.project === "alice-both");
  assert.deepEqual(rule.when.sources, ["qq", "wechat"]);
  assert.deepEqual(rule.when.members, ["alice"]);
  assert.deepEqual(rule.when.subjects, ["qq-private-10001/alice-both*", "wechat-private-wx-alice/alice-both*"]);
  assert.deepEqual(rule.channels, ["insoulforge", "insoulforge-wechat"]);
});

test("a member cannot write source, subjects, worker or channels", () => {
  for (const extra of [
    { source: "local" },
    { subjects: ["qq-private-10002/*"] },
    { worker: "w1" },
    { channels: ["desktop"] },
    { actors: ["10002"] },
  ]) {
    assert.throws(
      () => hub.project("add", { project: "alice-sneak", description: "x", ...extra }, "alice"),
      /成员建项目不能写/,
    );
  }
});

test("a member's project folder stays under its own root", () => {
  for (const cwd of ["/home/alice/elsewhere", "/home/alice/work/../x", "/etc"]) {
    assert.throws(() => hub.project("add", { project: "alice-escape", description: "x", cwd }, "alice"), /cwd 要写在/);
  }
  const made = hub.project(
    "add",
    { project: "alice-sub", description: "x", cwd: "/home/alice/work/sub/dir" },
    "alice",
  ) as any;
  assert.equal(made.cwd, "/home/alice/work/sub/dir");
});

test("a member without a device can neither create projects nor land on someone else's device", () => {
  assert.throws(() => hub.project("add", { project: "bob-own", description: "x" }, "bob"), /没有自己的节点/);
  assert.throws(
    () => hub.project("add", { project: "bob-own", description: "x", worker: "alice-pc" }, "bob"),
    /没有自己的节点/,
  );
  assert.throws(
    () => hub.project("add", { project: "w1-own", description: "x", worker: "w1" }, "bob"),
    /没有自己的节点/,
  );
});

test("a member sees only owned or shared projects", () => {
  const mine = hub.project("list", undefined, "alice") as any[];
  assert.deepEqual(mine.map((one) => one.project).sort(), ["alice-both", "alice-notes", "alice-sub"]);
  const theirs = hub.project("list", undefined, "bob") as any[];
  assert.deepEqual(
    theirs.map((one) => one.project),
    ["ops"],
  );
});

test("a source sees only its own reachable projects, without paths or agents", () => {
  const rows = hub.projectsForSource("qq") as any[];
  assert.deepEqual(rows.map((one) => one.project).sort(), ["alice-both", "alice-notes", "alice-sub", "ops"]);
  assert.ok(rows.every((one) => !("cwd" in one) && !("agent" in one) && !("worker" in one)));
  assert.deepEqual(
    (hub.projectsForSource("wechat") as any[]).map((one) => one.project),
    ["alice-both", "alice-sub"],
  );
});

test("a member deletes its own project and cannot delete a shared one", () => {
  assert.deepEqual(hub.project("remove", "alice-sub", "alice"), { project: "alice-sub", rules: ["QQ 任务 alice-sub"] });
  assert.throws(() => hub.project("remove", "ops", "bob"), /不是你的/);
  const rules = reader(rulesFile);
  assert.equal(rules.projectAccess["alice-sub"], undefined);
  assert.equal(
    rules.rules.some((one: any) => one.project === "alice-sub"),
    false,
  );
});

test("a device owner may remove a project another member created there, but not while it runs", () => {
  const current = reader(rulesFile);
  writeFileSync(
    rulesFile,
    JSON.stringify({
      ...current,
      members: {
        ...current.members,
        carol: { name: "Carol", worker: "alice-pc", actors: ["10003"], root: "/home/alice/work" },
      },
      projectAccess: { ...current.projectAccess, "carol-tool": { owner: "carol" } },
      rules: [
        ...current.rules,
        {
          name: "任务 carol-tool",
          when: { source: "qq", types: ["qq.task"], subjects: ["qq-private-10003/carol-tool*"] },
          to: "alice",
          project: "carol-tool",
          cwd: "/home/alice/work/carol-tool",
          prompt: "处理。",
        },
      ],
    }),
  );
  assert.deepEqual(hub.reloadRules(rulesFile), {});
  assert.equal((hub.project("remove", "carol-tool", "alice") as any).project, "carol-tool");
});

test("a project with queued work or an open card cannot be removed", () => {
  hub.project("add", { project: "alice-busy", description: "忙" }, "alice");
  const ack = hub.ingest("qq", {
    id: "busy-1",
    type: "qq.task",
    subject: "qq-private-10001/alice-busy",
    summary: "做点事",
    actor: "10001",
  });
  assert.deepEqual(ack.routed, ["QQ 任务 alice-busy"]);
  assert.throws(() => hub.project("remove", "alice-busy", "alice"), /还有排队或运行中的任务/);
  hub.execute("claimNext", ["alice-pc", "busy-claim"]);
  assert.throws(() => hub.project("remove", "alice-busy", "alice"), /还有排队或运行中的任务/);
});
