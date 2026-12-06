// Several people, one bot, one QQ each: a private task from one person must reach only that person's rule, and the
// example must stay a valid rules file with private-only routing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { taskOf } from "../plugins/qq-source/bridge.ts";

const env = { secret: "qq-team", publicUrl: "https://hub.test" };
const raw = readFileSync(new URL("../examples/qq-team/rules.json", import.meta.url), "utf8");
const filled = raw
  .replaceAll('"ALICE_QQ"', '"10001"')
  .replaceAll('"BOB_QQ"', '"10002"')
  .replaceAll('"CAROL_QQ"', '"10003"')
  .replaceAll("ALICE_QQ", "10001")
  .replaceAll("BOB_QQ", "10002")
  .replaceAll("CAROL_QQ", "10003");
const rules = parseRules(filled, 0, "UTC");

function hub() {
  let view = empty();
  let now = Date.UTC(2026, 11, 5, 0, 0, 0);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  let id = 0;
  const send = (actor: string, subject: string, summary = "做事") =>
    act("ingest", "qq", { id: `q${++id}`, type: "qq.task", subject, summary, actor, reply: subject });
  return { act, send, view: () => view };
}

test("the example routes each member's private task to their own rule", () => {
  const h = hub();
  const a = h.send("10001", "qq-private-10001");
  const b = h.send("10002", "qq-private-10002");
  assert.deepEqual([a.routed, b.routed], [["Alice 的商城"], ["Bob 的站点"]]);
});

test("one member's task does not reach another member's rule", () => {
  const h = hub();
  const only = h.send("10003", "qq-private-10003");
  assert.deepEqual(only.routed, ["Carol 的资料"]);
  const runs = rows(h.view(), "runs");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].rule, "Carol 的资料");
});

test("a subject for someone not in the example reaches no rule", () => {
  const h = hub();
  assert.deepEqual(h.send("10004", "qq-private-10004").routed, []);
});

test("a second member's real private message keeps its own subject and actor", () => {
  const task = taskOf(
    {
      post_type: "message",
      message_type: "private",
      self_id: 30003003,
      user_id: 10002,
      message_id: 7002,
      raw_message: "看一下站点",
      message: [{ type: "text", data: { text: "看一下站点" } }],
    },
    { allowed: ["10001", "10002", "10003"], bot: "30003003" },
  );
  assert.ok(task);
  assert.deepEqual([task.actor, task.subject, task.reply], ["10002", "qq-private-10002", "qq-private-10002"]);
  const h = hub();
  assert.deepEqual(h.send(task.actor, task.subject, task.summary).routed, ["Bob 的站点"]);
});
