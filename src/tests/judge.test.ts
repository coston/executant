// ============================================================================
// JUDGE FEATURE TESTS
// ============================================================================
// Tests for evaluateWithJudge: JSON parsing, pass/fail verdict, fence handling,
// and invalid-output error propagation.
//
// Integration tests for runClaudeWithJudge (via runWorkflow with llmAsJudge:true):
// retry on failure, feedback injection into the retry prompt, and exhaustion
// after MAX_JUDGE_RETRIES.
//
// Uses a mock claude binary installed into a temp dir prepended to PATH.

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateWithJudge,
  trimForJudge,
  JUDGE_OUTPUT_BUDGET,
} from "../runner.js";
import { reportedModel } from "../tasks/claude.js";
import type { ClaudeTask, Event, LogEvent, Workflow } from "../types.js";
import {
  collectEvents,
  collectEventsUntilError,
  installSequencedMock,
} from "./helpers.js";

// Creates a mock claude binary that emits one stream-json text event with the
// given response text, then exits 0. Uses a sidecar response file to avoid
// shell quoting issues with embedded JSON.
function installJudgeMock(
  responseText: string,
  opts: { exitCode?: number; stderr?: string } = {},
): { argsFile: string } {
  const mockDir = join(
    tmpdir(),
    `executant-judge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(mockDir, { recursive: true });

  const argsFile = join(mockDir, "args.txt");
  const responseFile = join(mockDir, "response.ndjson");
  const assistantLine = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: responseText }] },
  });
  const resultLine = JSON.stringify({ type: "result", total_cost_usd: 0.001 });
  writeFileSync(responseFile, `${assistantLine}\n${resultLine}\n`, "utf8");

  const mockScript = join(mockDir, "claude");
  writeFileSync(
    mockScript,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\ncat "${responseFile}"\n` +
      (opts.stderr
        ? `printf '%s\\n' ${JSON.stringify(opts.stderr)} >&2\n`
        : "") +
      `exit ${opts.exitCode ?? 0}\n`,
    "utf8",
  );
  chmodSync(mockScript, 0o755);

  process.env["PATH"] = `${mockDir}:${process.env["PATH"] ?? ""}`;

  return { argsFile };
}

describe("evaluateWithJudge", () => {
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

  test("evaluateWithJudge always uses Claude regardless of EXECUTANT_PROVIDER", async () => {
    // Judge tasks hardcode provider:"claude" so they're never routed to OpenCode
    // or broken by an unsupported provider env var.
    process.env["EXECUTANT_PROVIDER"] = "unsupported-provider-xyz";
    installJudgeMock('{"pass":true,"reasoning":"ok","feedback":""}');
    const result = await evaluateWithJudge("step", "Do X", "output");
    assert.equal(result.pass, true);
  });

  test("PASS verdict returns pass:true and empty feedback", async () => {
    installJudgeMock(
      '{"pass":true,"reasoning":"Output is complete and correct","feedback":""}',
    );
    const result = await evaluateWithJudge("my-step", "Do X", "Done X");
    assert.deepEqual(result, {
      pass: true,
      feedback: "",
      reasoning: "Output is complete and correct",
    });
  });

  test("FAIL verdict returns pass:false with feedback", async () => {
    installJudgeMock(
      '{"pass":false,"reasoning":"Output is incomplete","feedback":"needs more detail"}',
    );
    const result = await evaluateWithJudge("my-step", "Do X", "Partial X");
    assert.deepEqual(result, {
      pass: false,
      feedback: "needs more detail",
      reasoning: "Output is incomplete",
    });
  });

  test("JSON wrapped in code fences is still parsed correctly", async () => {
    installJudgeMock(
      '```json\n{"pass":true,"reasoning":"Looks good","feedback":""}\n```',
    );
    const result = await evaluateWithJudge("my-step", "Do X", "Done");
    assert.equal(result.pass, true);
    assert.equal(result.feedback, "");
  });

  test("JSON wrapped in plain fences is still parsed correctly", async () => {
    installJudgeMock(
      '```\n{"pass":false,"reasoning":"Bad","feedback":"fix it"}\n```',
    );
    const result = await evaluateWithJudge("my-step", "Do X", "Bad output");
    assert.equal(result.pass, false);
    assert.equal(result.feedback, "fix it");
  });

  test("a verdict survives the CLI failing its own structured-output retries", async () => {
    // error_max_structured_output_retries means the grammar rejected the
    // model's answer until the CLI gave up — but the answer itself was
    // emitted as text every time, and it is a verdict about a step whose work
    // is already done. Throwing it away turns a graded step into an ungraded
    // one for a packaging failure.
    installJudgeMock(
      '{"pass":false,"reasoning":"Tests are missing","feedback":"add a test for the error path"}',
      {
        exitCode: 1,
        stderr:
          "error_max_structured_output_retries: Error: Failed to provide valid structured output after max retries",
      },
    );
    const result = await evaluateWithJudge("my-step", "Do X", "Partial X");
    assert.deepEqual(result, {
      pass: false,
      feedback: "add a test for the error path",
      reasoning: "Tests are missing",
    });
  });

  test("the last attempt wins when a failed call left several behind", async () => {
    installJudgeMock(
      '{"pass":true,"feedback":"first"}\n{"pass":false,"feedback":"final"}',
      { exitCode: 1, stderr: "error_max_structured_output_retries" },
    );
    const result = await evaluateWithJudge("my-step", "Do X", "X");
    assert.deepEqual(result, { pass: false, feedback: "final" });
  });

  test("a verdict wrapped under a single key is still read", async () => {
    installJudgeMock(
      '{"output":{"pass":true,"reasoning":"fine","feedback":""}}',
    );
    const result = await evaluateWithJudge("my-step", "Do X", "X");
    assert.equal(result.pass, true);
  });

  test("a failed call with no recoverable verdict still throws the CLI error", async () => {
    // Nothing to salvage here, so the caller must see the real reason. The
    // runner turns this into an ungraded attempt rather than a dead workflow.
    installJudgeMock("I was unable to evaluate this step.", {
      exitCode: 1,
      stderr: "error_max_structured_output_retries",
    });
    await assert.rejects(
      () => evaluateWithJudge("my-step", "Do X", "X"),
      /claude exited with code 1/,
    );
  });

  test("judge runs with read-only tools so it can verify a claim it is not shown", async () => {
    // The judge sees the step's text output only — never its tool calls or
    // their results. Without tools of its own it has failed steps for evidence
    // that existed on disk, so the grant is asserted rather than assumed.
    const { argsFile } = installJudgeMock(
      '{"pass":true,"reasoning":"ok","feedback":""}',
    );
    await evaluateWithJudge("my-step", "Do X", "Done X");

    const args = readFileSync(argsFile, "utf8").split("\n");
    const granted = args[args.indexOf("--allowedTools") + 1];
    assert.equal(granted, "Read,Grep,Glob");
    assert.ok(
      !/Edit|Write|Bash/.test(granted ?? ""),
      `Judge must stay read-only. Got: ${granted}`,
    );
  });

  test("completely unparseable response throws (--json-schema prevents this in production)", async () => {
    installJudgeMock("I'll verify the output and provide my evaluation.");
    await assert.rejects(
      () => evaluateWithJudge("my-step", "Do X", "output"),
      /SyntaxError|JSON/i,
    );
  });
});

// ============================================================================
// Integration helpers for runClaudeWithJudge
// ============================================================================

// Mirrors the constant in runner.ts — kept in sync manually so the exhaustion
// test knows exactly how many call-pairs to pre-populate.
const MAX_JUDGE_RETRIES = 5;

function logEvents(events: Event[]): LogEvent[] {
  return events.filter((e): e is LogEvent => e.type === "log");
}

function judgeResponse(pass: boolean, feedback: string): string {
  return JSON.stringify({
    pass,
    reasoning: pass
      ? "Output meets all criteria"
      : "Output does not meet criteria",
    feedback,
  });
}

function judgeWorkflow(stepName: string): Workflow {
  return {
    goal: "judge integration test",
    tasks: [
      {
        type: "claude" as const,
        name: stepName,
        prompt: "Write a comprehensive report.",
        llmAsJudge: true,
      } satisfies ClaudeTask,
    ],
  };
}

// ============================================================================
// runClaudeWithJudge integration tests
// ============================================================================

describe("runClaudeWithJudge — integration", () => {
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

  test("passing verdict on first attempt skips retries", async () => {
    installSequencedMock(["main step output", judgeResponse(true, "")]);

    const events = await collectEvents(judgeWorkflow("report"));
    const logs = logEvents(events);

    assert.ok(
      logs.some((e) => e.text === "[judge] PASS"),
      "Expected PASS log",
    );
    assert.ok(
      !logs.some((e) => e.text.includes("[judge] FAIL")),
      "Expected no FAIL log",
    );
    assert.ok(
      !logs.some((e) => e.text.includes("Retrying")),
      "Expected no retry log",
    );
    assert.ok(events.some((e) => e.type === "workflow:complete"));
  });

  test("failing verdict retries and injects judge feedback into the next prompt", async () => {
    const feedbackText = "add specific metrics and deadlines";

    const { promptsDir } = installSequencedMock([
      "first attempt output", // main step, attempt 0 → call index 0
      judgeResponse(false, feedbackText), // judge, attempt 0      → call index 1
      "improved output", // main step, attempt 1 → call index 2
      judgeResponse(true, ""), // judge, attempt 1      → call index 3
    ]);

    const events = await collectEvents(judgeWorkflow("report"));
    const logs = logEvents(events);

    assert.ok(
      logs.some(
        (e) => e.text.includes("[judge] FAIL") && e.text.includes(feedbackText),
      ),
      `Expected FAIL log containing feedback. Got: ${logs.map((e) => e.text).join(" | ")}`,
    );
    assert.ok(
      logs.some((e) => e.text.includes("[judge] Retrying")),
      "Expected retry log",
    );
    assert.ok(
      logs.some((e) => e.text === "[judge] PASS"),
      "Expected eventual PASS log",
    );
    assert.ok(events.some((e) => e.type === "workflow:complete"));

    // Feedback must appear in the retry prompt sent to Claude on attempt 1 (call index 2).
    const retryPrompt = readFileSync(join(promptsDir, "2.txt"), "utf8");
    assert.ok(
      retryPrompt.includes(feedbackText),
      `Expected feedback "${feedbackText}" injected into retry prompt. Got: ${retryPrompt.slice(0, 200)}`,
    );
    // The rejected attempt goes in too. A retry starts from a clean context, so
    // feedback alone leaves the model rebuilding the deliverable from nothing
    // and regressing the parts the judge never objected to.
    assert.ok(
      retryPrompt.includes("first attempt output"),
      `Expected the rejected attempt injected into retry prompt. Got: ${retryPrompt.slice(0, 400)}`,
    );
  });

  test("a judge that cannot return a verdict accepts the attempt instead of killing the run", async () => {
    // Call 0 is the step, call 1 is the judge — and the judge crashes, the way
    // the CLI does when its structured output never validates. That says
    // nothing about the step, whose work is already on disk, so the run
    // continues ungraded rather than discarding it.
    installSequencedMock(["step output that is probably fine", "unused"], {
      exitCodes: { 1: 1 },
    });

    const { events, error } = await collectEventsUntilError(
      judgeWorkflow("report"),
    );

    assert.equal(error, undefined, `Expected no error. Got: ${error?.message}`);
    assert.ok(events.some((e) => e.type === "workflow:complete"));

    const logs = logEvents(events);
    assert.ok(
      logs.some(
        (e) =>
          e.level === "warn" &&
          e.text.includes("Could not evaluate") &&
          e.text.includes("ungraded"),
      ),
      `Expected an ungraded-acceptance warning. Got: ${logs.map((e) => e.text).join(" | ")}`,
    );
    assert.ok(
      !logs.some((e) => e.text.includes("[judge] FAIL")),
      "A judge crash is not a FAIL verdict",
    );
  });

  test("gives up with a clear error after MAX_JUDGE_RETRIES failures", async () => {
    const responses: string[] = [];
    for (let i = 0; i < MAX_JUDGE_RETRIES; i++) {
      responses.push("main step output");
      responses.push(judgeResponse(false, "still not good enough"));
    }

    installSequencedMock(responses);

    const { events, error } = await collectEventsUntilError(
      judgeWorkflow("critical-step"),
    );

    assert.ok(error, "Expected an error to be thrown");
    assert.ok(
      error!.message.includes("critical-step"),
      `Expected step name in error. Got: ${error!.message}`,
    );
    assert.ok(
      error!.message.includes(`${MAX_JUDGE_RETRIES} attempts`),
      `Expected attempt count in error. Got: ${error!.message}`,
    );

    const logs = logEvents(events);
    assert.equal(
      logs.filter((e) => e.text.includes("[judge] FAIL")).length,
      MAX_JUDGE_RETRIES,
      `Expected ${MAX_JUDGE_RETRIES} FAIL logs`,
    );
    assert.ok(
      !logs.some((e) => e.text === "[judge] PASS"),
      "Expected no PASS log",
    );
  });
});

describe("trimForJudge", () => {
  test("leaves output within budget untouched", () => {
    const output = "a short deliverable";
    assert.equal(trimForJudge(output), output);
  });

  test("leaves output exactly at the budget untouched", () => {
    const output = "x".repeat(JUDGE_OUTPUT_BUDGET);
    assert.equal(trimForJudge(output), output);
  });

  test("keeps the end of oversized output, not the start", () => {
    // The deliverable is what the step finished with; the narration that
    // preceded it is the working-out.
    const output = `${"n".repeat(JUDGE_OUTPUT_BUDGET)}THE-DELIVERABLE`;
    const trimmed = trimForJudge(output);
    assert.ok(trimmed.endsWith("THE-DELIVERABLE"));
    assert.ok(trimmed.includes("earlier output trimmed"));
  });

  test("says it trimmed, so the judge does not read a cut as an omission", () => {
    const trimmed = trimForJudge("y".repeat(JUDGE_OUTPUT_BUDGET + 1));
    assert.ok(trimmed.startsWith("[earlier output trimmed"));
  });
});

describe("judge accounting and input size — integration", () => {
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

  test("the judge's own cost reaches the run stream", async () => {
    // A structured call returns a value instead of streaming, so grading used
    // to spend real money that the run report never saw. Both the step and its
    // judge emit a cost event from the mock, so two must arrive.
    installSequencedMock(["main step output", judgeResponse(true, "")]);

    const events = await collectEvents(judgeWorkflow("report"));
    const costs = events.filter((e) => e.type === "output:cost");

    assert.equal(costs.length, 2, "expected the step's cost and the judge's");
  });

  test("an oversized step output is trimmed before the judge sees it", async () => {
    const deliverable = "THE-DELIVERABLE";
    const bloated = `${"narration ".repeat(4000)}${deliverable}`;
    assert.ok(
      bloated.length > JUDGE_OUTPUT_BUDGET,
      "fixture must exceed budget",
    );

    const { promptsDir } = installSequencedMock([
      bloated,
      judgeResponse(true, ""),
    ]);
    await collectEvents(judgeWorkflow("report"));

    const judgePrompt = readFileSync(join(promptsDir, "1.txt"), "utf8");
    assert.ok(
      judgePrompt.includes("earlier output trimmed"),
      "judge prompt should say it was trimmed",
    );
    assert.ok(
      judgePrompt.includes(deliverable),
      "the deliverable at the end must survive the trim",
    );
    assert.ok(
      judgePrompt.length < bloated.length,
      "judge prompt should be smaller than the raw output",
    );
  });
});

describe("reportedModel", () => {
  test("picks the highest-cost model, and nothing when none is reported", () => {
    assert.equal(
      reportedModel({ small: { costUSD: 0.001 }, big: { costUSD: 0.5 } }),
      "big",
    );
    assert.equal(reportedModel(undefined), undefined);
    assert.equal(reportedModel({}), undefined);
  });
});
