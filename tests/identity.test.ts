// One person may enter through QQ and WeChat. The member is the person; the actor is only the platform account. Failure
// cases: two members claim one platform account, a rule's members filter matches someone unbound, or old actors stop
// working when identities are introduced.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { memberOf, type Rules } from "../kernel/rules.ts";
import { parseRules, RulesError } from "../protocol/rules.ts";

const base = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
const env = { secret: "identity", publicUrl: "https://hub.test" };
const bound = (extra: object = {}) =>
  parseRules(
    JSON.stringify({
      ...base,
      sources: { ...base.sources, qq: { name: "QQ" }, wechat: { name: "微信" } },
      members: {
        vantablack: {
          name: "Vantablack",
          identities: { qq: ["1991849113"], wechat: ["1000000001"] },
        },
      },
      rules: [
        {
          name: "我的任务",
          when: { sources: ["qq", "wechat"], types: ["qq.task", "wechat.task"], members: ["vantablack"] },
          to: "a1",
          project: "mine",
          cwd: "~/mine",
          prompt: "处理。",
        },
      ],
      ...extra,
    }),
    0,
    "UTC",
  );

function hub(rules: Rules) {
  let view = empty();
  let now = Date.UTC(2026, 11, 7, 0, 0, 0);
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  return { act, view: () => view };
}

test("one member owns both platform accounts", () => {
  const rules = bound();
  assert.equal(memberOf(rules, "qq", "1991849113"), "vantablack");
  assert.equal(memberOf(rules, "wechat", "1000000001"), "vantablack");
  assert.equal(memberOf(rules, "qq", "1000000001"), undefined, "the same number in another source is not this person");
});

test("a rule with members takes either entry and records one member", () => {
  const h = hub(bound());
  const qq = h.act("ingest", "qq", {
    id: "q1",
    type: "qq.task",
    subject: "qq-private-1991849113/mine",
    actor: "1991849113",
  });
  const wx = h.act("ingest", "wechat", {
    id: "w1",
    type: "wechat.task",
    subject: "wechat-private-1000000001/mine",
    actor: "1000000001",
  });
  assert.deepEqual([qq.routed, wx.routed], [["我的任务"], ["我的任务"]]);
  assert.deepEqual(
    rows(h.view(), "events").map((event) => [event.actor, event.member]),
    [
      ["1991849113", "vantablack"],
      ["1000000001", "vantablack"],
    ],
  );
});

test("a rule's members filter refuses an unbound actor", () => {
  const h = hub(bound());
  const other = h.act("ingest", "qq", {
    id: "q2",
    type: "qq.task",
    subject: "qq-private-2000000000/mine",
    actor: "2000000000",
  });
  assert.deepEqual(other.routed, []);
});

test("one platform account cannot belong to two members", () => {
  assert.throws(
    () =>
      bound({
        members: {
          alice: { name: "Alice", identities: { qq: ["10001"] } },
          bob: { name: "Bob", identities: { qq: ["10001"] } },
        },
      }),
    (error: unknown) =>
      error instanceof RulesError && error.issues.some((issue) => issue.includes("同时绑给了成员「alice」和「bob」")),
  );
});

test("old actors keep working without identities", () => {
  const rules = parseRules(
    JSON.stringify({
      ...base,
      members: { alice: { name: "Alice", worker: "w1", source: "app", actors: ["10001"] } },
      rules: [
        {
          name: "旧规则",
          when: { source: "app", types: ["feedback.new"], actors: ["10001"] },
          to: "a1",
          cwd: "~/x",
          prompt: "处理。",
        },
      ],
    }),
    0,
    "UTC",
  );
  assert.equal(memberOf(rules, "app", "10001"), "alice");
  assert.equal(memberOf(rules, "ops", "10001"), undefined, "a flat actor is tied to its declared source");
  const h = hub(rules);
  const ack = h.act("ingest", "app", { id: "old", type: "feedback.new", subject: "#1", actor: "10001" });
  assert.deepEqual(ack.routed, ["旧规则"]);
});

