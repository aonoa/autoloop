// `agent-autoloop usage` is the per-round view, not the day's total. Failure cases: a round that reported nothing reads as
// zero; one missing figure hides the others; the limit stops at the hub's first page of 60; a named run comes back as an
// older one; a rule filter is lost while paging; a run claimed but not ended is counted as work that cost something.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { setup } from "./helpers.ts";
import { usageTotals, usageText } from "../cli/usage-report.ts";

const home = setup("usage-report");

test("each figure is counted on its own, and nothing reported is not zero", () => {
  const totals = usageTotals([
    { id: 1, rule: "A", state: "done", attempts: 0, usage: { input: 10, output: 2, cached: 4 } },
    { id: 2, rule: "A", state: "done", attempts: 0, usage: { input: 5, cost: 0 } },
    { id: 3, rule: "A", state: "done", attempts: 0, usage: null },
  ]);
  assert.deepEqual(totals, {
    rounds: 3,
    total: { input: 15, output: 2, cached: 4, cost: 0 },
    missing: { input: 1, output: 2, cached: 2, cost: 2 },
  });
  const text = usageText(
    [
      { id: 1, rule: "意见", state: "done", attempts: 0, usage: { input: 10, output: 2, cached: 4 } },
      { id: 2, rule: "意见", state: "done", attempts: 0, usage: null },
    ],
    { timezone: "Asia/Shanghai", color: false, columns: 100 },
  );
  assert.match(text, /^2 轮合计 · 输入 10（1 轮没上报） · 输出 2（1 轮没上报） · 缓存 4（1 轮没上报） · 费用 未上报$/m);
  assert.match(text, /#2 意见\n +用量没上报/);
  assert.match(text, /#1 意见\n +输入 10 · 输出 2 · 缓存 4 · 费用 未上报/);
});

test("the real command reads recent rounds across pages, one rule, and one named run", async () => {
  const hub = await import("./hub.ts");
  const { serve } = await import("../host/http.ts");
  const server = serve(0);
  await new Promise((resolve) => server.once("listening", resolve));
  after(() => {
    server.closeAllConnections();
    server.close();
    if (hub.db.isOpen) hub.db.close();
  });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      owner: hub.addKey("owner", "reader"),
    }),
  );
  const clock = Date.now();
  const round = (id: string, source: string, type: string, usage: object | undefined, subject = id) => {
    hub.ingest(source, { id, type, subject }, clock);
    const job = ["w1", "w2"].map((one) => hub.claimNext(one, `claim-${id}-${one}`, clock)).find(Boolean)!;
    hub.finish(job.run, job.token, { outcome: "done", summary: "好了", ...(usage && { usage }) }, clock);
    return job.run;
  };
  const runs: number[] = [];
  for (let i = 0; i < 65; i++)
    runs.push(
      round(
        `feedback-${i}`,
        "app",
        "feedback.new",
        i === 64 ? undefined : { input: 10, output: 1, cost: 0.01 },
        `subject-${Math.floor(i / 3)}`,
      ),
    );
  const alert = round("alert", "ops", "alert.raised", { input: 100, output: 20, cached: 50, cost: 0.5 });
  const cli = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../bin/agent-autoloop.ts"), ...args],
          { env: process.env },
        )
      ).stdout,
    );

  const recent = await cli("usage", "--last", "61", "--json");
  assert.equal(recent.totals.rounds, 61);
  assert.equal(recent.totals.input, 690);
  assert.equal(recent.totals.missing.input, 1);
  assert.equal(recent.rounds.at(-1).id, runs[5]);

  const only = await cli("usage", "意见", "--last", "3", "--json");
  assert.deepEqual(
    only.rounds.map((run: { id: number }) => run.id),
    runs.slice(-3).reverse(),
  );
  assert.equal(only.totals.input, 20);

  const one = await cli("usage", String(alert), "--json");
  assert.deepEqual(
    one.rounds.map((run: { id: number }) => run.id),
    [alert],
  );
  assert.equal(one.totals.cached, 50);

  const shown = await promisify(execFile)(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      join(import.meta.dirname, "../bin/agent-autoloop.ts"),
      "usage",
      "--last",
      "2",
    ],
    { env: process.env },
  );
  assert.match(shown.stdout, /2 轮合计/);
  assert.match(shown.stdout, /用量没上报/);
});
