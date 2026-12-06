// A member key must not turn the hub into everyone's owner. Failure cases: a rule with a matching source and subject
// still takes another member's actor; a member sees a project it does not own or share; clearing projectAccess hides
// projects only members saw instead of leaving them owner-only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { isAdmin, projectsOfMember, workerOwned, workersOfMember } from "../kernel/rules.ts";
import { workerVisible } from "../kernel/rules.ts";

const env = { secret: "members", publicUrl: "https://hub.test" };
const base = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
const rules = parseRules(
  JSON.stringify({
    ...base,
    members: {
      alice: { name: "Alice", worker: "w1", actors: ["10001"], root: "~/work" },
      bob: { name: "Bob", worker: "w2", actors: ["10002"], root: "~/work" },
    },
    projectAccess: {
      notes: { owner: "alice", members: ["alice"] },
      ops: { owner: "owner", members: ["alice", "bob"] },
    },
    workerAccess: {
      w1: { owner: "alice", members: ["alice"] },
      w2: { owner: "bob", members: ["bob"] },
    },
    rules: base.rules.map((rule: any) =>
      rule.name === "意见"
        ? { ...rule, project: "notes", when: { ...rule.when, actors: ["10001"] } }
        : rule.name === "告警"
          ? { ...rule, project: "ops" }
          : rule,
    ),
  }),
  0,
  "UTC",
);

function hub() {
  let view = empty();
  let now = Date.UTC(2026, 11, 6, 0, 0, 0);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  return { act, view: () => view };
}

test("a rule with actors only takes that member's events", () => {
  const h = hub();
  const alice = h.act("ingest", "app", { id: "a", type: "feedback.new", subject: "#1", actor: "10001" });
  const bob = h.act("ingest", "app", { id: "b", type: "feedback.new", subject: "#1", actor: "10002" });
  assert.deepEqual(alice.routed, ["意见"]);
  assert.deepEqual(bob.routed, [], "another member's actor cannot enter the rule");
});

test("projectAccess names the owner and the extra members who may see a project", () => {
  const noted = rules.projectAccess!.notes;
  const ops = rules.projectAccess!.ops;
  assert.deepEqual([noted.owner, noted.members], ["alice", ["alice"]]);
  assert.deepEqual([ops.owner, ops.members], ["owner", ["alice", "bob"]]);
  assert.equal(rules.members!.alice.actors![0], "10001");
});

test("workerAccess keeps a member on its own devices", () => {
  assert.deepEqual([...workersOfMember(rules, "alice")], ["w1"]);
  assert.deepEqual([...workersOfMember(rules, "bob")], ["w2"]);
  assert.deepEqual([...projectsOfMember(rules, "bob")], ["ops"]);
});

test("an admin member sees every project and device", () => {
  const admin = parseRules(
    JSON.stringify({
      ...base,
      members: {
        vantablack: { name: "Vantablack", role: "admin", worker: "w1" },
        alice: { name: "Alice", worker: "w2" },
      },
      projectAccess: { notes: { owner: "alice" }, ops: { owner: "owner" } },
      workerAccess: { w1: { owner: "vantablack" }, w2: { owner: "alice" } },
      rules: base.rules.map((rule: any) =>
        rule.name === "意见" ? { ...rule, project: "notes" } : { ...rule, project: "ops" },
      ),
    }),
    0,
    "UTC",
  );
  assert.ok(isAdmin(admin, "vantablack"));
  assert.deepEqual([...projectsOfMember(admin, "vantablack")].sort(), ["notes", "ops"]);
  assert.deepEqual([...workersOfMember(admin, "vantablack")].sort(), ["w1", "w2"]);
});

test("a member can only create work on a device shared with it", () => {
  const rulesWithDevices = parseRules(
    JSON.stringify({
      ...base,
      members: { alice: { name: "Alice", worker: "w2" }, bob: { name: "Bob", worker: "w1" } },
      workerAccess: { w1: { owner: "bob" }, w2: { owner: "alice" } },
    }),
    0,
    "UTC",
  );
  assert.equal(workerVisible(rulesWithDevices, "alice", "w2"), true);
  assert.equal(workerVisible(rulesWithDevices, "alice", "w1"), false);
});

test("owning a device is what lets a member create and remove its projects", () => {
  const owned = parseRules(
    JSON.stringify({
      ...base,
      members: { alice: { name: "Alice", worker: "w1" }, bob: { name: "Bob" } },
      workerAccess: { w1: { owner: "alice" }, w2: { owner: "owner", members: ["bob"] } },
    }),
    0,
    "UTC",
  );
  assert.equal(workerOwned(owned, "alice", "w1"), true);
  assert.equal(workerOwned(owned, "alice", "w2"), false, "a shared device is not owned");
  assert.equal(owned.members!.bob.worker, undefined, "a member without a device has no worker");
});

test("a worker owned by one member is not visible to another", () => {
  const shared = parseRules(
    JSON.stringify({
      ...base,
      members: { alice: { name: "Alice", worker: "w1" }, bob: { name: "Bob", worker: "w2" } },
      projectAccess: { notes: { owner: "alice" } },
      workerAccess: { w1: { owner: "alice" }, w2: { owner: "bob" } },
      rules: base.rules.map((rule: any) => (rule.name === "意见" ? { ...rule, project: "notes" } : rule)),
    }),
    0,
    "UTC",
  );
  assert.deepEqual([...workersOfMember(shared, "alice")], ["w1"]);
  assert.deepEqual([...workersOfMember(shared, "bob")], ["w2"]);
});
