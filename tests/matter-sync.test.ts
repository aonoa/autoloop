// Different entrances can reach the same work: a chat message, a follow-up, a private question. Failure cases: a round of
// one rule cannot see the live rounds of another rule that declared the same matter, so two agents do it twice; a round
// cannot close the earlier question that started it, so an old card keeps asking after the work is done; closing by matter
// reaches another source's card, a card created after this round was claimed, or a card whose rule names no matter.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";
import { invariants } from "../sim/invariants.ts";

const env = { secret: "matter", publicUrl: "https://hub.test" };
const give = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));
const rules = parseRules(
  JSON.stringify({
    ...give,
    rules: give.rules.map((rule: { name: string }) =>
      rule.name === "意见" || rule.name === "告警" ? { ...rule, matter: "dispatch/group-1" } : rule,
    ),
  }),
  0,
  "UTC",
);

function hub() {
  let view = empty();
  let now = Date.UTC(2026, 10, 5, 0, 0, 0);
  const log: Fact[] = [];
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  let id = 0;
  const send = (app: string, type: string, subject = "#1") => act("ingest", app, { id: `m${++id}`, type, subject });
  return { act, send, now: () => now, view: () => view, check: () => invariants(view, log) };
}

test("a round sees live work on the same declared matter from another rule", () => {
  const h = hub();
  h.send("app", "feedback.new");
  h.send("ops", "alert.raised", "x");
  // Both rules declared the same matter and are queued at once. 意见 has lane #1 and 告警 is not parallel, so its lane
  // is "": the shared matter, not the lane, is what makes them related.
  const first = h.act("claimNext", "w2", "c1");
  assert.equal(first.rule.name, "告警");
  const second = h.act("claimNext", "w1", "c2");
  assert.equal(second.rule.name, "意见");
  assert.ok(
    second.thread?.related.some((entry: { rule: string }) => entry.rule === "告警"),
    "the other rule's live matter is named",
  );
  assert.equal(second.thread?.id, "dispatch/group-1");
  h.check();
});

test("a lane-less round sees every lane of its declared matter", () => {
  const h = hub();
  h.send("app", "feedback.new", "#1");
  h.send("ops", "alert.raised", "#2");
  const first = h.act("claimNext", "w2", "c1");
  assert.equal(first.rule.name, "告警");
  assert.equal(first.thread?.lane, "", "the alert rule runs one lane");
  const second = h.act("claimNext", "w1", "c2");
  assert.equal(second.rule.name, "意见");
  assert.ok(
    second.thread?.related.some((entry: { rule: string }) => entry.rule === "告警"),
    "a lane-less round covers every lane of the matter",
  );
  h.check();
});

test("two named lanes of the same matter cannot see or close each other", () => {
  const h = hub();
  h.send("app", "feedback.new", "#1");
  const first = h.act("claimNext", "w1", "c1");
  h.act("finish", first.run, first.token, {
    outcome: "done",
    ask: [{ title: "旧的", text: "问", options: ["好", "不"], key: "old" }],
  });
  const oldCard = rows(h.view(), "cards", { key: "thread:意见:#1:old" })[0];
  h.send("app", "feedback.new", "#2");
  const second = h.act("claimNext", "w1", "c2");
  assert.equal(second.thread?.lane, "#2");
  assert.ok(
    !second.thread?.related.some(
      (entry: { rule: string; lane: string }) => entry.rule === first.rule.name && entry.lane === "#1",
    ),
    "another named lane is another piece of work",
  );
  const ack = h.act("finish", second.run, second.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-1",
  });
  assert.ok(!ack.rejected.some((item: { what?: string }) => item.what === "resolveMatter"));
  assert.equal(rows(h.view(), "cards", { id: oldCard.id })[0].state, "open");
  h.check();
});

test("finish with resolveMatter closes only earlier cards on that matter", () => {
  const h = hub();
  h.send("app", "feedback.new", "#1");
  const old = h.act("claimNext", "w1", "c1");
  h.act("finish", old.run, old.token, {
    outcome: "done",
    ask: [{ title: "旧的", text: "问", options: ["好", "不"], key: "old" }],
  });
  const oldCard = rows(h.view(), "cards", { key: "thread:意见:#1:old" })[0];
  assert.equal(oldCard.state, "open");

  h.send("app", "feedback.new", "#1");
  const done = h.act("claimNext", "w1", "c2");
  const ack = h.act("finish", done.run, done.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-1",
  });
  assert.deepEqual(ack.rejected, []);
  assert.equal(rows(h.view(), "cards", { key: "thread:意见:#1:old" })[0].state, "closed");
  h.check();
});

test("a wrong resolveMatter refuses the sweep and leaves the card open", () => {
  const h = hub();
  h.send("app", "feedback.new", "#1");
  const first = h.act("claimNext", "w1", "c1");
  h.act("finish", first.run, first.token, {
    outcome: "done",
    ask: [{ title: "旧的", text: "问", options: ["好", "不"], key: "old" }],
  });
  const oldCard = rows(h.view(), "cards", { key: "thread:意见:#1:old" })[0];
  h.send("app", "feedback.new", "#1");
  const done = h.act("claimNext", "w1", "c2");
  const ack = h.act("finish", done.run, done.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-2",
  });
  assert.equal(ack.rejected.length, 1);
  assert.equal(rows(h.view(), "cards", { id: oldCard.id })[0].state, "open");
  h.check();
});

test("a source's own card belongs to no matter and is never closed by resolveMatter", () => {
  const h = hub();
  const asked = h.act("createCard", {
    key: "source-notice",
    kind: "notice",
    title: "来源自己的",
    text: "这条不属于任何规则",
    source: "app",
  });
  h.send("app", "feedback.new", "#1");
  const done = h.act("claimNext", "w1", "c1");
  const ack = h.act("finish", done.run, done.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-1",
  });
  assert.deepEqual(ack.rejected, []);
  assert.equal(rows(h.view(), "cards", { id: asked.card })[0].state, "open");
  h.check();
});

test("a card created after the round was claimed is not swept in", () => {
  const h = hub();
  h.send("app", "feedback.new", "#1");
  const done = h.act("claimNext", "w1", "c1");
  h.send("app", "feedback.new", "#1");
  const late = h.act("createCard", {
    key: "late",
    kind: "notice",
    title: "后来的",
    text: "领活之后才来的",
    rule: "意见",
    lane: "#1",
    source: "app",
  });
  const ack = h.act("finish", done.run, done.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-1",
  });
  assert.deepEqual(ack.rejected, []);
  assert.equal(rows(h.view(), "cards", { id: late.card })[0].state, "open");
  h.check();
});

test("different matters leave each other's cards alone", () => {
  const h = hub();
  const changed = parseRules(
    JSON.stringify({
      ...give,
      rules: give.rules.map((rule: { name: string }) =>
        rule.name === "意见"
          ? { ...rule, matter: "other/work" }
          : rule.name === "告警"
            ? { ...rule, matter: "dispatch/group-1" }
            : rule,
      ),
    }),
    0,
    "UTC",
  );
  h.act("rules", changed);
  h.send("app", "feedback.new", "#1");
  const first = h.act("claimNext", "w1", "c1");
  h.act("finish", first.run, first.token, {
    outcome: "done",
    ask: [{ title: "旧的", text: "问", options: ["好", "不"], key: "old" }],
  });
  const oldCard = rows(h.view(), "cards", { key: "thread:意见:#1:old" })[0];
  h.send("ops", "alert.raised", "#2");
  const second = h.act("claimNext", "w2", "c2");
  const ack = h.act("finish", second.run, second.token, {
    outcome: "done",
    summary: "做完了",
    resolveMatter: "dispatch/group-1",
  });
  assert.deepEqual(ack.rejected, []);
  assert.equal(rows(h.view(), "cards", { id: oldCard.id })[0].state, "open");
  h.check();
});
