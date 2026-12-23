// ============================================================================
// STRUCTURED EVENT TESTS (step:healing, step:judge, output:cost index)
// ============================================================================
// Asserts the structured events emitted alongside the free-text
// [self-healing]/[judge] logs: exact sequences, attempt counters, exit codes,
// and that runWorkflow patches the -1 index sentinel to the real step index.
//
// Uses mock claude binaries installed into temp dirs prepended to PATH.

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import type {
  Event,
  StepHealingEvent,
  StepJudgeEvent,
  Workflow,
} from "../types.js";
import { MAX_JUDGE_RETRIES } from "../runner.js";
import {
  collectEvents,
  collectEventsUntilError,
  flakyCommand,
  installMockClaude,
  installSequencedMock,
} from "./helpers.js";

function healingEvents(events: Event[]): StepHealingEvent[] {
  return events.filter((e): e is StepHealingEvent => e.type === "step:healing");
}

function judgeEvents(events: Event[]): StepJudgeEvent[] {
  return events.filter((e): e is StepJudgeEvent => e.type === "step:judge");
}

function judgeVerdict(pass: boolean, feedback: string): string {
  return JSON.stringify({ pass, reasoning: "evaluated", feedback });
}

/** A leading log step pushes the step under test to index 1, proving the -1
 *  sentinel is patched to the real index rather than accidentally matching 0. */
function withMarkerStep(task: Workflow["tasks"][number]): Workflow {
  return {
    goal: "structured events test",
    tasks: [{ type: "log", name: "marker", message: "start" }, task],
  };
}

// Top-level wrapper serialises all describe blocks: sibling describes can run
// concurrently, which would leak process.env mutations between them.
describe("structured events", { concurrency: 1 }, () => {
  let originalPath: string;
  let originalProvider: string | undefined;

  beforeEach(() => {
    originalPath = process.env["PATH"] ?? "";
    originalProvider = process.env["EXECUTANT_PROVIDER"];
    delete process.env["EXECUTANT_PROVIDER"];
  });

  afterEach(() => {
    process.env["PATH"] = originalPath;
    if (originalProvider === undefined)
      delete process.env["EXECUTANT_PROVIDER"];
    else process.env["EXECUTANT_PROVIDER"] = originalProvider;
  });

  // --------------------------------------------------------------------------
  // step:healing
  // --------------------------------------------------------------------------

  describe("step:healing", () => {
    test("first-try success emits no step:healing events", async () => {
      const wf = withMarkerStep({
        type: "command",
        name: "passing",
        command: "echo ok",
        selfHealing: true,
      });

      const events = await collectEvents(wf);
      assert.deepEqual(healingEvents(events), []);
    });

    test("success after retry emits attempt-failed then healed with patched index", async () => {
      installMockClaude();
      const wf = withMarkerStep({
        type: "command",
        name: "flaky",
        command: flakyCommand(1),
        selfHealing: true,
        maxHealingAttempts: 3,
      });

      const events = await collectEvents(wf);
      assert.deepEqual(healingEvents(events), [
        {
          type: "step:healing",
          index: 1,
          phase: "attempt-failed",
          attempt: 1,
          maxAttempts: 3,
          exitCode: 1,
        },
        {
          type: "step:healing",
          index: 1,
          phase: "healed",
          attempt: 2,
          maxAttempts: 3,
        },
      ]);

      // Cost events from the healing Claude invocation carry the step's index.
      const costs = events.filter((e) => e.type === "output:cost");
      assert.deepEqual(costs, [
        { type: "output:cost", index: 1, name: "flaky", usd: 0.001 },
      ]);
    });

    test("exhaustion emits attempt-failed per retry then exhausted with exit code", async () => {
      installMockClaude();
      const wf = withMarkerStep({
        type: "command",
        name: "doomed",
        command: "exit 42",
        selfHealing: true,
        maxHealingAttempts: 3,
      });

      const { events, error } = await collectEventsUntilError(wf);
      assert.ok(error, "Expected an error after exhausting attempts");
      assert.deepEqual(healingEvents(events), [
        {
          type: "step:healing",
          index: 1,
          phase: "attempt-failed",
          attempt: 1,
          maxAttempts: 3,
          exitCode: 42,
        },
        {
          type: "step:healing",
          index: 1,
          phase: "attempt-failed",
          attempt: 2,
          maxAttempts: 3,
          exitCode: 42,
        },
        {
          type: "step:healing",
          index: 1,
          phase: "exhausted",
          attempt: 3,
          maxAttempts: 3,
          exitCode: 42,
        },
      ]);
    });
  });

  // --------------------------------------------------------------------------
  // step:judge
  // --------------------------------------------------------------------------

  describe("step:judge", () => {
    const wf = () =>
      withMarkerStep({
        type: "claude",
        name: "report",
        prompt: "Write a comprehensive report.",
        llmAsJudge: true,
      });

    /** A mock response whose result message reports a model and a cost. */
    const reply = (text: string, model: string, usd: number) => ({
      text,
      result: {
        total_cost_usd: usd,
        modelUsage: {
          [model]: { costUSD: usd },
          "helper-model": { costUSD: usd / 100 },
        },
      },
    });

    /** Drops the wall-clock field so events can be compared exactly. */
    const stable = (events: StepJudgeEvent[]) =>
      events.map(({ judgeDurationMs, ...rest }) => {
        assert.equal(typeof judgeDurationMs, "number");
        return rest;
      });

    test("pass on first attempt emits one self-contained step:judge", async () => {
      installSequencedMock([
        reply("main step output", "step-model", 0.01),
        reply(judgeVerdict(true, ""), "judge-model", 0.002),
      ]);

      const events = await collectEvents(wf());
      assert.deepEqual(stable(judgeEvents(events)), [
        {
          type: "step:judge",
          index: 1,
          name: "report",
          verdict: "pass",
          attempt: 1,
          maxAttempts: MAX_JUDGE_RETRIES,
          reasoning: "evaluated",
          stepModel: "step-model",
          stepUsd: 0.01,
          judgeModel: "judge-model",
          judgeProvider: "claude",
          judgeUsd: 0.002,
        },
      ]);
    });

    test("fail then pass reports a separate cost for each attempt", async () => {
      const feedback = "add specific metrics and deadlines";
      installSequencedMock([
        reply("first attempt output", "step-model", 0.01),
        reply(judgeVerdict(false, feedback), "judge-model", 0.002),
        reply("improved output", "step-model", 0.03),
        reply(judgeVerdict(true, ""), "judge-model", 0.004),
      ]);

      const verdicts = stable(judgeEvents(await collectEvents(wf())));
      assert.deepEqual(
        verdicts.map((v) => [v.verdict, v.attempt, v.stepUsd, v.judgeUsd]),
        [
          ["fail", 1, 0.01, 0.002],
          ["pass", 2, 0.03, 0.004],
        ],
      );
      assert.equal(verdicts[0]!.feedback, feedback);
      assert.equal(verdicts[1]!.feedback, undefined);
    });

    test("an ungraded verdict still reports what the failed judge spent", async () => {
      installSequencedMock(
        [
          reply("main step output", "step-model", 0.01),
          reply("not json at all", "judge-model", 0.002),
        ],
        { exitCodes: { 1: 1 } },
      );

      const events = await collectEvents(wf());
      const [verdict, ...rest] = stable(judgeEvents(events));
      assert.equal(rest.length, 0);
      assert.equal(verdict!.verdict, "ungraded");
      assert.equal(verdict!.attempt, 1);
      assert.equal(verdict!.feedback, undefined);
      assert.equal(verdict!.stepUsd, 0.01);
      assert.equal(verdict!.judgeModel, "judge-model");
      assert.equal(verdict!.judgeUsd, 0.002);
      assert.ok(events.some((e) => e.type === "workflow:complete"));
    });

    test("the judge's usage is named judge:<step>; the step's keeps the plain name", async () => {
      installSequencedMock([
        reply("main step output", "step-model", 0.01),
        reply(judgeVerdict(true, ""), "judge-model", 0.002),
      ]);

      const events = await collectEvents(wf());
      const costs = events.filter((e) => e.type === "output:cost");
      assert.deepEqual(
        costs.map((c) => [c.name, c.model, c.usd]),
        [
          ["report", "step-model", 0.01],
          ["judge:report", "judge-model", 0.002],
        ],
      );
      const usages = events.filter((e) => e.type === "output:usage");
      assert.ok(usages.every((u) => u.index === 1));
    });

    test("with no reported model or cost the fields are left out", async () => {
      installSequencedMock([
        { text: "main step output", result: { total_cost_usd: undefined } },
        { text: judgeVerdict(true, ""), result: { total_cost_usd: undefined } },
      ]);

      const events = await collectEvents(wf());
      const [verdict] = judgeEvents(events);
      for (const key of ["stepModel", "stepUsd", "judgeUsd"]) {
        assert.ok(!(key in verdict!), `${key} should be absent`);
      }
      // The judge falls back to the model it was resolved to.
      assert.ok(verdict!.judgeModel);
      assert.equal(events.filter((e) => e.type === "output:cost").length, 0);
    });

    describe("inside loops and nested workflows", () => {
      const allPass = () =>
        installSequencedMock(Array(4).fill(judgeVerdict(true, "")));

      const loop = (concurrency?: number): Workflow => ({
        goal: "loop",
        tasks: [
          {
            type: "forEach",
            name: "each",
            forEach: ["a", "b"],
            ...(concurrency ? { concurrency } : {}),
            inner: [
              {
                type: "claude",
                name: "write {{item}}",
                prompt: "Write {{item}}.",
                llmAsJudge: true,
              },
            ],
          },
        ],
      });

      for (const concurrency of [undefined, 2]) {
        test(`forEach (concurrency ${concurrency ?? "off"}): name is the loop, inner is shared and unsubstituted`, async () => {
          allPass();
          const verdicts = judgeEvents(await collectEvents(loop(concurrency)));
          assert.equal(verdicts.length, 2);
          assert.ok(verdicts.every((v) => v.name === "each"));
          assert.ok(verdicts.every((v) => v.inner === "write {{item}}"));
        });
      }

      test("a nested workflow's child step becomes inner, not name", async () => {
        installSequencedMock(Array(2).fill(judgeVerdict(true, "")));
        const child: Workflow = {
          goal: "child",
          tasks: [
            {
              type: "claude",
              name: "child step",
              prompt: "Do it.",
              llmAsJudge: true,
            },
          ],
        };
        const parent: Workflow = {
          goal: "parent",
          tasks: [
            { type: "log", name: "marker", message: "start" },
            {
              type: "workflow",
              name: "outer",
              ref: "./c.yaml",
              workflow: child,
            },
          ],
        };

        const events = await collectEvents(parent);
        const [verdict] = judgeEvents(events);
        assert.equal(verdict!.name, "outer");
        assert.equal(verdict!.inner, "child step");
        assert.equal(verdict!.index, 1);
        const names = events
          .filter((e) => e.type === "output:cost")
          .map((c) => c.name);
        assert.deepEqual(names, ["outer", "judge:outer"]);
      });
    });
  });

  // --------------------------------------------------------------------------
  // output:cost index patching
  // --------------------------------------------------------------------------

  describe("output:cost index", () => {
    test("output:cost events carry the real step index", async () => {
      installMockClaude();
      const wf = withMarkerStep({
        type: "claude",
        name: "ask",
        prompt: "Do a thing.",
      });

      const events = await collectEvents(wf);
      const costs = events.filter((e) => e.type === "output:cost");
      assert.deepEqual(costs, [
        { type: "output:cost", index: 1, name: "ask", usd: 0.001 },
      ]);
    });
  });
});
