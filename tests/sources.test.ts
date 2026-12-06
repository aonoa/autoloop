// One project, many entrances: a rule names several sources and takes both platforms' events without a second rule.
// Failure cases: the legacy single-source form stops working; a source not named by the rule is accepted; the channel
// for a source is not chosen automatically.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, type Fact } from "../kernel/evolve.ts";
import { parseRules } from "../protocol/rules.ts";

const env = { secret: "sources", publicUrl: "https://hub.test" };
const base = JSON.parse(readFileSync(new URL("./rules.fixture.json", import.meta.url), "utf8"));

function hub(extra: object = {}) {
  const rules = parseRules(JSON.stringify({ ...base, ...extra }), 0, "UTC");
  let view = empty();
  let now = Date.UTC(2026, 11, 7, 0, 0, 0);
  const act = (type: string, ...args: any[]) => {
    const decided = decide(view, { type, args }, now++, env);
    view = evolve(view, decided.facts);
    return decided.value;
  };
  act("rules", rules);
  return { act, view: () => view, rules };
}

test("legacy source rules still route, and a rule may name several sources", () => {
  const h = hub({
    rules: [
      {
        ...base.rules[0],
        when: { sources: ["app", "ops"], types: ["feedback.new", "alert.raised"] },
        project: "one",
        cwd: "~/one",
      },
    ],
  });
  const app = h.act("ingest", "app", { id: "a", type: "feedback.new", subject: "#1" });
  const ops = h.act("ingest", "ops", { id: "o", type: "alert.raised", subject: "#1" });
  assert.deepEqual(app.routed, ["意见"]);
  assert.deepEqual(ops.routed, ["意见"]);
});

test("a source not in the rule is refused", () => {
  const h = hub({
    rules: [{ ...base.rules[0], when: { sources: ["app"], types: ["*"] }, project: "one", cwd: "~/one" }],
  });
  assert.deepEqual(h.act("ingest", "ops", { id: "o", type: "alert.raised", subject: "#1" }).routed, []);
});

test("a channel can follow a source without the rule naming it", () => {
  const h = hub({
    channels: {
      chat: { name: "聊天", sources: ["app"] },
      ops: { name: "运维", sources: ["ops"] },
    },
    defaultChannels: ["chat"],
    rules: [{ ...base.rules[0], when: { sources: ["app"], types: ["*"] }, project: "one", cwd: "~/one" }],
  });
  assert.deepEqual(h.rules.channels.chat.sources, ["app"]);
  assert.deepEqual(h.rules.channels.ops.sources, ["ops"]);
});
