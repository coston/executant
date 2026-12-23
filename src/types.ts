// ============================================================================
// CORE TYPES
// ============================================================================
// The entire system is built around these types. Every task produces a stream
// of Events. The UI consumes events and builds ExecutionState. Nothing is
// communicated via raw strings — all data flows through the event model.

// ----------------------------------------------------------------------------
// Tasks
// ----------------------------------------------------------------------------

/** Shared fields present on every task type. */
interface BaseTask {
  /** Unique identifier for this step within the workflow. */
  name: string;
  /** When true, a failure in this step does not abort the workflow. */
  continueOnError?: boolean;
}

/** Emits a single log line with no side effects. Useful for progress markers. */
export interface LogTask extends BaseTask {
  type: "log";
  message: string;
}

/** Runs an arbitrary bash command. Streams stdout/stderr as output:text events. */
export interface CommandTask extends BaseTask {
  type: "command";
  command: string;
  /**
   * When true (default for script steps), failures trigger a multi-pass Claude
   * repair loop. Claude gets the error output plus accumulated context from prior
   * attempts and full tool access to diagnose and fix the issue. The command is
   * re-run after each fix, up to maxHealingAttempts times.
   * Set to false to disable and fail immediately on error.
   */
  selfHealing?: boolean;
  /** Max self-healing attempts before giving up. Defaults to 5. */
  maxHealingAttempts?: number;
  /**
   * Resolved file path where the runner writes the step's stdout after
   * successful completion. Populated by load-workflow from the `output:` YAML
   * field (which names a var whose value is the file path).
   */
  output?: string;
  /** Kill the process and throw TimeoutError after this many seconds. */
  timeoutSeconds?: number;
}

/** Which coding-agent CLI backend executes a prompt step. */
export type AgentProvider = "claude" | "opencode";

/** Invokes a coding-agent CLI (Claude or OpenCode) via child_process.spawn. Streams AI output as structured events. */
export interface ClaudeTask extends BaseTask {
  type: "claude";
  prompt: string;
  /**
   * Which provider runs this step. Defaults to the EXECUTANT_PROVIDER env var,
   * then falls back to "claude".
   */
  provider?: AgentProvider;
  /** Subset of Claude tools to allow. Defaults to a safe general-purpose set. */
  allowedTools?: string[];
  /** Permission mode passed to the agent CLI. Defaults to 'bypassPermissions'. */
  permissionMode?: "bypassPermissions" | "default";
  /** JSON Schema object passed via --json-schema to enforce structured output (Claude only). */
  jsonSchema?: Record<string, unknown>;
  /** Text appended to the system prompt via --append-system-prompt (Claude only). */
  appendSystemPrompt?: string;
  /** Session id the CLI starts this step under, via --session-id (Claude only). */
  sessionId?: string;
  /**
   * Session id the CLI continues, via --resume (Claude only). The prompt still
   * goes in on stdin — it is the resumed session's next turn.
   */
  resume?: string;
  /** MCP config — a file path or inline JSON — passed via --mcp-config (Claude only). */
  mcpConfig?: string;
  /** Model override. For Claude: model name like "sonnet". For OpenCode: "provider/model" like "llama-qwen7b/qwen2.5-coder-7b". */
  model?: string;
  /** OpenCode --agent flag. Ignored by the Claude runner. */
  agent?: string;
  /**
   * When true, after the step completes Claude evaluates its own output.
   * If the verdict is FAIL the step retries up to 5 times.
   */
  llmAsJudge?: boolean;
  /**
   * Resolved file paths whose contents are prepended to the prompt at runtime.
   * Populated by load-workflow from the `context:` YAML field (which names vars
   * whose values are file paths).
   */
  contextFiles?: string[];
  /**
   * Resolved file path the step is expected to have produced (typically via
   * Write/Edit tool calls) by the time it completes. Populated by load-workflow
   * from the `output:` YAML field (which names a var whose value is the file
   * path) — the same field CommandTask uses for capturing stdout, but here the
   * runner only checks the file exists after the step; a prompt step's real
   * artifact is whatever it wrote, not its narration text, so there's nothing
   * meaningful to capture. Missing file fails the step.
   */
  output?: string;
  /** Kill the agent subprocess and throw TimeoutError after this many seconds. */
  timeoutSeconds?: number;
}

/**
 * Runs child tasks once per item in a list.
 * The list is either an inline array or a shell command whose newline-split
 * output provides the items. `{{item}}` in each inner task's fields is
 * substituted at runtime for each iteration.
 */
export interface ForEachTask extends BaseTask {
  type: "forEach";
  forEach: string[] | string;
  /**
   * Template tasks — {{item}} will be substituted per iteration.
   * Always an array; single-task forEach is normalized to [task] at load time.
   * Nested ForEachTask is supported for multi-level iteration.
   */
  inner: Task[];
  /**
   * Run up to this many iterations concurrently, in batches (batch N+1 starts
   * once batch N fully settles — not a streaming pool). Omitted or 1 keeps
   * the original strictly-sequential behavior unchanged. `--from-step`
   * resuming into a concurrent forEach is not supported — the runner warns
   * and reruns every iteration from the start.
   */
  concurrency?: number;
  /**
   * Shell command run after each round's inner steps succeed (`repeat` loops
   * only). Exit 0 ends the loop early; the last round failing fails the step.
   */
  until?: string;
  /**
   * File that receives the round number, exit code and output tail of each
   * failed `until` check. Written empty before round 1 so rounds can read it.
   */
  untilOutput?: string;
}

/**
 * Runs another workflow (local file or URL) as a self-contained sub-run.
 * Resolution happens eagerly, before execution starts: `loadWorkflow`/
 * `parseWorkflow` produce this with `workflow: null`, and `resolveWorkflow`
 * (src/resolve-workflow.ts) fetches, parses, and recursively resolves the
 * referenced file before the top-level Workflow is handed to `runWorkflow`.
 * `workflow` is therefore never null by the time the runner sees it — treated
 * as an invariant (asserted, not modeled away) the same way the codebase's
 * `const _: never = task` exhaustiveness checks treat other "can't happen"
 * states.
 */
export interface WorkflowTask extends BaseTask {
  type: "workflow";
  /** Reference as written in YAML (local path or URL) — kept for display/debugging. */
  ref: string;
  /** From the step's `vars:` map, already templated against the parent's vars. */
  refVars?: Record<string, string>;
  workflow: Workflow | null;
}

export type Task =
  | LogTask
  | CommandTask
  | ClaudeTask
  | ForEachTask
  | WorkflowTask;

// ----------------------------------------------------------------------------
// Events  (discriminated union — the primary communication contract)
// ----------------------------------------------------------------------------

/** Fired once when the entire workflow begins. */
export interface WorkflowStartEvent {
  type: "workflow:start";
  workflow: Workflow;
}

/** Fired once when all steps have completed (or the last error was swallowed). */
export interface WorkflowCompleteEvent {
  type: "workflow:complete";
  workflow: Workflow;
  durationMs: number;
  /** Last 100 lines of combined stdout/stderr from the final step. */
  lastOutput?: string;
}

/** Fired when execution is stopped cooperatively via the .executant-cancel file. */
export interface WorkflowCancelledEvent {
  type: "workflow:cancelled";
  workflow: Workflow;
  durationMs: number;
}

/** Fired when a step begins executing. */
export interface StepStartEvent {
  type: "step:start";
  index: number;
  name: string;
}

/** Fired when a step finishes successfully. */
export interface StepCompleteEvent {
  type: "step:complete";
  index: number;
  name: string;
  durationMs: number;
}

/** Fired when a step throws. If continueOnError is set, execution continues. */
export interface StepErrorEvent {
  type: "step:error";
  index: number;
  name: string;
  error: Error;
  /** Last 100 lines of combined stdout/stderr from the failing step. */
  lastOutput?: string;
}

/** Fired when a step is skipped due to --step or --from-step filters. */
export interface StepSkipEvent {
  type: "step:skip";
  index: number;
  name: string;
}

/** Fired at the start of each forEach iteration so the UI can show progress. */
export interface StepIterationEvent {
  type: "step:iteration";
  index: number;
  item: string;
  iteration: number; // 1-based
  total: number;
}

/** Fired before each child step within a multi-step forEach iteration. */
export interface StepInnerEvent {
  type: "step:inner";
  index: number; // parent forEach step index
  iteration: number; // 1-based
  innerIndex: number; // 0-based child step index
  innerTotal: number; // total child steps
  name: string; // child step name ({{item}} already substituted)
}

/**
 * Fired when one forEach iteration's own inner steps finish, success or not.
 * Sequential forEach never needed this — the next step:iteration (or the
 * parent step:complete/step:error as a final sweep) was always enough to
 * infer completion, because at most one iteration was ever running. Under
 * concurrency multiple iterations run at once and can finish in any order,
 * so completion needs its own signal identifying WHICH iteration it's for.
 */
export interface StepIterationCompleteEvent {
  type: "step:iteration-complete";
  index: number; // parent forEach step index
  iteration: number; // 1-based
  status: "complete" | "error";
  /** Set when status is "error" — the failing inner step's error message. */
  error?: string;
}

/** A line of plain text output from a command or Claude's text blocks. */
export interface OutputTextEvent {
  type: "output:text";
  /**
   * 0-based step index. Inner generators (log, forEach iterations) emit -1 as
   * a sentinel; runWorkflow patches this to the real step index before yielding
   * downstream.
   */
  index: number;
  text: string;
}

/**
 * A structured tool invocation emitted by Claude.
 * The UI can format this richly (e.g. "[Read] src/foo.ts") instead of
 * showing the raw JSON that stream-parser.sh used to parse.
 */
export interface OutputToolEvent {
  type: "output:tool";
  /**
   * 0-based step index. Inner generators emit -1 as a sentinel;
   * runWorkflow patches this to the real step index before yielding downstream.
   */
  index: number;
  tool: string;
  input: Record<string, unknown>;
}

/** API cost reported at the end of a Claude invocation. */
export interface OutputCostEvent {
  type: "output:cost";
  /**
   * 0-based step index. Inner generators emit -1 as a sentinel;
   * runWorkflow patches this to the real step index before yielding downstream.
   */
  index: number;
  /** Top-level step name (patched by runWorkflow); `judge:<name>` for the judge's own call. */
  name: string;
  /** Full model id the CLI reported (highest-cost entry of modelUsage); omitted when unknown. */
  model?: string;
  usd: number;
}

/**
 * Token counts mirroring the Anthropic API's usage object.
 * cacheCreationTokens/cacheReadTokens count toward the same per-request
 * context size as inputTokens for pricing-tier purposes, but are broken out
 * because they're billed at different rates.
 *
 * NOTE: as carried by OutputUsageEvent these are the Claude CLI's *cumulative*
 * totals for the whole invocation, summed over every API call the step made —
 * not the size of any single call. See OutputContextEvent.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/**
 * Token usage reported at the end of a Claude invocation, alongside
 * output:cost — read from the CLI's final `result` message, whose counts are
 * summed across every API call the step made. A step that ran 25 turns
 * re-read its cached prefix 25 times, so these totals measure *throughput*,
 * not how full any one call's context window got. For that, see
 * OutputContextEvent.
 */
export interface OutputUsageEvent {
  type: "output:usage";
  /**
   * 0-based step index. Inner generators emit -1 as a sentinel;
   * runWorkflow patches this to the real step index before yielding downstream.
   */
  index: number;
  /** Top-level step name (patched by runWorkflow); `judge:<name>` for the judge's own call. */
  name: string;
  /** Full model id the CLI reported (highest-cost entry of modelUsage); omitted when unknown. */
  model?: string;
  usage: TokenUsage;
}

/**
 * How full the running SESSION's context window is: input + cache creation +
 * cache read, the tokens that actually occupy a window (output tokens do
 * not). Each prompt step is one `claude -p` session, and this describes that
 * one session — never a total across steps.
 *
 * Re-emitted as the session grows. A session's turns are the same
 * conversation measured again each time, not separate amounts to add up, so
 * a consumer REPLACES the previous value rather than accumulating: across
 * the three turns of a real run this reads 37,670 -> 37,844 -> 38,166, and
 * 38,166 is the session's occupancy, not their 113,680 sum.
 *
 * Read from the stream's `assistant` messages, deduplicated by message id
 * (the CLI emits one per content block, all sharing that turn's usage).
 * Deliberately separate from OutputUsageEvent, whose cumulative totals
 * divided by a window overstate occupancy by roughly the turn count — which
 * is what made a long step read 3781.1k against a 200k limit.
 */
export interface OutputContextEvent {
  type: "output:context";
  /**
   * 0-based step index. Inner generators emit -1 as a sentinel;
   * runWorkflow patches this to the real step index before yielding downstream.
   */
  index: number;
  /** Context tokens the session occupies as of its latest turn. */
  tokens: number;
}

export type RateLimitStatus = "allowed" | "allowed_warning" | "rejected";

export interface RateLimitWindow {
  /** 0..1 share of the window already used. */
  utilization: number;
  /** Unix seconds when the window resets. */
  resetsAt: number;
}

/**
 * The provider's own view of the account's usage limit, forwarded from the
 * CLI's `rate_limit_event` whenever it changes. Re-emitted as state changes;
 * a consumer REPLACES the previous value, never accumulates.
 *
 * Purely a relay: executant does not act on it (no pausing, no switching),
 * and a `rejected` run still fails the way it always has. The point is that
 * an orchestrator learns a subscription is running dry *before* the hard
 * stop, rather than only from the final failure.
 */
export interface OutputRateLimitEvent {
  type: "output:rate-limit";
  /**
   * 0-based step index. Inner generators emit -1 as a sentinel;
   * runWorkflow patches this to the real step index before yielding downstream.
   */
  index: number;
  status: RateLimitStatus;
  /** Unix seconds; the window the provider considers binding right now. */
  resetsAt?: number;
  rateLimitType?: string;
  /** 0..1 for the binding window. */
  utilization?: number;
  windows?: {
    five_hour?: RateLimitWindow;
    seven_day?: RateLimitWindow;
  };
}

/** Schema-validated JSON object from a Claude invocation that used --json-schema. */
export interface OutputStructuredEvent {
  type: "output:structured";
  data: unknown;
}

/** Informational messages from the runner itself (not from commands/Claude). */
export interface LogEvent {
  type: "log";
  level: "info" | "warn" | "error";
  text: string;
}

/** Fired when the user injects a message into the running Claude step via the TUI. */
export interface StepInterjectionEvent {
  type: "step:interjection";
  index: number;
  message: string;
}

/** Fired by the self-healing loop as it progresses. index uses the -1 sentinel. */
export interface StepHealingEvent {
  type: "step:healing";
  index: number;
  phase: "attempt-failed" | "healed" | "exhausted";
  /** 1-based attempt just concluded. */
  attempt: number;
  maxAttempts: number;
  /** Present on attempt-failed / exhausted. */
  exitCode?: number;
}

/**
 * Fired after each LLM-as-judge evaluation completes (or fails to). index uses
 * the -1 sentinel. Self-contained: a consumer never needs the events before it.
 */
export interface StepJudgeEvent {
  type: "step:judge";
  index: number;
  /** Top-level step name, exactly as step:start reports it (patched by runWorkflow). */
  name: string;
  /** Child step name as written (`{{item}}` unsubstituted) when judged inside a loop or nested workflow. */
  inner?: string;
  /** "ungraded": the judge could not return a verdict and the attempt was accepted. */
  verdict: "pass" | "fail" | "ungraded";
  /** 1-based. */
  attempt: number;
  maxAttempts: number;
  /** Present on fail. */
  feedback?: string;
  /** The judge's reasoning, on a pass too, when it gave any. */
  reasoning?: string;
  /** Model that produced this attempt (reported, else the resolved one). */
  stepModel?: string;
  /** What this attempt cost, judge excluded; omitted when nobody reported it. */
  stepUsd?: number;
  /** Model that judged (reported, else the resolved one). */
  judgeModel?: string;
  /** Provider that judged. */
  judgeProvider: string;
  /** What the judge call cost, even when it failed; omitted when unknown. */
  judgeUsd?: number;
  /** Wall-clock time of the judge call. */
  judgeDurationMs: number;
}

/**
 * A single actionable change the retrospective suggests for the workflow file.
 * `step` names the step it applies to, or is omitted for workflow-wide advice.
 */
export interface RetrospectiveSuggestion {
  step?: string;
  issue: string;
  change: string;
  severity: "high" | "medium" | "low";
}

/** Post-mortem produced after a step fails fatally. */
export interface Retrospective {
  /** Name of the step that failed. */
  step: string;
  /** One-sentence plain-language account of what happened. */
  summary: string;
  /** The underlying reason, not the surface symptom. */
  rootCause: string;
  /** Concrete lines from the failing output that support the diagnosis. */
  evidence: string[];
  /** Changes to the workflow file that would prevent or survive this failure. */
  suggestions: RetrospectiveSuggestion[];
  /**
   * True when the suggestions can be applied to the workflow YAML by `refine`.
   * False when the fault is in the codebase or environment, not the workflow.
   */
  workflowFixable: boolean;
  /**
   * Natural-language instruction to feed `executant refine` when the user
   * accepts the suggestions. Empty when workflowFixable is false.
   */
  refineInstruction: string;
}

/**
 * Fired after a fatal step failure, once the post-mortem has been generated.
 * Emitted immediately before the runner rethrows, so the TUI can render it.
 */
export interface StepRetrospectiveEvent {
  type: "step:retrospective";
  index: number;
  retrospective: Retrospective;
}

/**
 * What happened during one step, kept for the whole run (not discarded when
 * the step succeeds) so a later efficiency analysis can see where prompting
 * actually struggled — not just what the task file says the step should do.
 */
export interface StepSummary {
  name: string;
  durationMs: number;
  costUsd: number;
  /**
   * Judge/healing history for this step, in order (`describeQualityEvent`
   * formatted) — empty when the step passed clean on the first attempt.
   * This is the direct evidence of "where the prompting fell short": a
   * judge FAIL's feedback or a self-healing fix says why, in a way the
   * step's bare success/failure never does.
   */
  qualityEvents: string[];
  /** True when this step failed but continue_on_error let the run proceed. */
  failed?: boolean;
}

/**
 * Summary produced once a run finishes successfully: total time and API
 * usage, how much of that usage fell in Anthropic's long-context pricing
 * tier (>200k tokens in a single call's context), what happened step by
 * step, and — only when requested — a one-sentence efficiency idea for the
 * task file grounded in that history.
 */
export interface RunReport {
  durationMs: number;
  totalCostUsd: number;
  totalTokens: TokenUsage;
  /**
   * Tokens billed at the extended-context rate: the sum, across every call
   * whose own context (input + cache) individually exceeded 200,000 tokens,
   * of the amount past that threshold. A running total across many small
   * calls never contributes here — only a single call that was that large.
   */
  overflowTokens: number;
  /** Number of calls that individually crossed the 200k-token threshold. */
  overflowCalls: number;
  /** One entry per step that ran, in order. */
  stepNarrative: StepSummary[];
  /**
   * Absent unless EXECUTANT_REPORT_SUGGESTION=1 (opt-in — off by default so
   * CI/automated runs are never disturbed) or the TUI's on-demand analysis
   * has been requested and completed for this report.
   */
  suggestion?: string;
}

/**
 * Fired once, immediately before workflow:complete, when a run finishes
 * successfully at the top level. Not emitted for nested `workflow:` steps
 * (see RunOptions.report) or for cancelled/fatally-failed runs.
 */
export interface WorkflowReportEvent {
  type: "workflow:report";
  report: RunReport;
}

export type Event =
  | WorkflowStartEvent
  | WorkflowCompleteEvent
  | WorkflowCancelledEvent
  | StepStartEvent
  | StepCompleteEvent
  | StepErrorEvent
  | StepSkipEvent
  | StepIterationEvent
  | StepInnerEvent
  | StepIterationCompleteEvent
  | OutputTextEvent
  | OutputToolEvent
  | OutputCostEvent
  | OutputUsageEvent
  | OutputContextEvent
  | OutputRateLimitEvent
  | OutputStructuredEvent
  | LogEvent
  | StepInterjectionEvent
  | StepHealingEvent
  | StepJudgeEvent
  | StepRetrospectiveEvent
  | WorkflowReportEvent;

// ----------------------------------------------------------------------------
// Run options  (CLI flags, not YAML — passed to runWorkflow)
// ----------------------------------------------------------------------------

/**
 * Dot-notation path for resuming from a nested step. Each element is 1-based.
 * [stepIdx] | [stepIdx, iteration] | [stepIdx, iteration, childIdx, ...]
 * Components alternate: step → iteration → child-step → iteration → …
 */
export type FromStepTarget = number[];

export interface RunOptions {
  /** Run only this step: match by name or 1-based index string. */
  stepFilter?: string;
  /** Resume from this 1-based path (e.g. [3] or [3,2] or [2,5,4,3]). */
  fromStep?: FromStepTarget;
  /** Stop after this 1-based top-level step (inclusive). Combine with fromStep for a range. */
  toStep?: number;
  /** Directory where the .executant-cancel file is checked. Defaults to process.cwd(). */
  workDir?: string;
  /**
   * Generate a post-mortem when a step ends the run. Defaults to the
   * EXECUTANT_RETROSPECTIVE env var (on unless set to "0").
   */
  retrospective?: boolean;
  /**
   * Generate a workflow:report on successful completion. Defaults to true.
   * Set to false for nested `workflow:` sub-runs so only the outermost run
   * produces a report — otherwise every child workflow would waste a
   * suggestion-generation call whose result is never surfaced.
   */
  report?: boolean;
}

// ----------------------------------------------------------------------------
// Workflow
// ----------------------------------------------------------------------------

/**
 * Where a workflow "lives" — used to resolve a `workflow:` step's relative
 * reference to another taskfile. A remote origin's relative references always
 * resolve to a URL (via `new URL(ref, origin.url)`), never the local
 * filesystem, even for a reference that looks like an absolute local path —
 * see `resolveWorkflowRef` in src/lib/remote-workflow.ts.
 */
export type Origin =
  | { kind: "local"; dir: string }
  | { kind: "remote"; url: string };

export interface Workflow {
  /** Human-readable description shown in the UI header. */
  goal: string;
  /** Ordered list of steps. Executed sequentially by default. */
  tasks: Task[];
  /** Shared key/value pairs substituted into prompts and commands. */
  vars?: Record<string, string>;
  /**
   * Absolute path to the YAML file this workflow was loaded from. Absent for
   * remote workflows and for workflows constructed in memory (e.g. tests) —
   * the retrospective can then report but not offer to update the file.
   */
  sourcePath?: string;
  /** Raw YAML text this workflow was parsed from, used by the retrospective. */
  source?: string;
  /** Where this workflow was loaded from, for resolving nested `workflow:` references. */
  origin?: Origin;
}

// ----------------------------------------------------------------------------
// Execution State  (derived from the event stream by the UI reducer)
// ----------------------------------------------------------------------------

export type TaskStatus =
  | "pending"
  | "running"
  | "complete"
  | "error"
  | "skipped";

/** A single forEach iteration's state, including history of completed iterations. */
export interface IterationRecord {
  item: string;
  /** 1-based iteration counter. */
  iteration: number;
  /** Total number of iterations. */
  total: number;
  status: "running" | "complete" | "error";
  startTime: number;
  endTime?: number;
  /** Set when the iteration is running a named child step (innerTotal > 1). */
  inner?: { index: number; total: number; name: string };
}

export interface TaskState {
  task: Task;
  status: TaskStatus;
  startTime?: number;
  endTime?: number;
  /** Rolling buffer of output lines rendered in the log pane. */
  lines: string[];
  error?: Error;
  /** Per-iteration records for forEach steps; grows as iterations start/finish. */
  iterationHistory?: IterationRecord[];
}

export interface ExecutionState {
  workflow: Workflow;
  tasks: TaskState[];
  currentIndex: number;
  startTime: number;
  endTime?: number;
  /** Accumulated list of file paths written via the Write tool across all steps. */
  writtenFiles: string[];
  /** Post-mortem for the step that failed the run, once it has been generated. */
  retrospective?: Retrospective;
  /** Run summary, populated once workflow:report fires on successful completion. */
  report?: RunReport;
  /** The provider's latest usage-limit state; replaced on every output:rate-limit. */
  rateLimit?: OutputRateLimitEvent;
}

// ----------------------------------------------------------------------------
// Interject Channel  (bridges TUI key input → runner subprocess stdin)
// ----------------------------------------------------------------------------

/**
 * Queues user interjection messages for prepending to the next Claude step's
 * prompt. The Claude CLI requires stdin EOF before processing, so mid-execution
 * injection is not possible — messages are always queued and consumed by
 * runStep before starting the next Claude invocation.
 */
export class InterjectChannel {
  private _queue: string[] = [];

  /** Called by the TUI when the user submits an interjection message. */
  interject(message: string): void {
    this._queue.push(message);
  }

  /** Drains and returns any queued messages (for non-Claude steps to consume). */
  consumeQueue(): string[] {
    const q = this._queue.slice();
    this._queue = [];
    return q;
  }
}

/** Raw step shape as parsed from YAML before normalisation. */
export type RawStep = {
  name: string;
  type?: "prompt" | "script" | "log" | "command" | "workflow";
  prompt?: string;
  command?: string;
  message?: string;
  continue_on_error?: boolean;
  self_healing?: boolean;
  max_healing_attempts?: number;
  output?: string;
  llm_as_judge?: boolean;
  allowed_tools?: string[];
  forEach?: string[] | string;
  concurrency?: number;
  repeat?: number;
  until?: string;
  context?: string[];
  steps?: RawStep[];
  timeout_seconds?: number;
  /** Which provider runs this prompt step. */
  provider?: AgentProvider;
  /** Model override for this step. */
  model?: string;
  /** Appended to the CLI's own system prompt for this step only. */
  append_system_prompt?: string;
  /** Start the step's session under this id (`--session-id`). Exclusive with `resume`. */
  session_id?: string;
  /** Continue an earlier session by id (`--resume`); the prompt is its next turn. Exclusive with `session_id`. */
  resume?: string;
  /** MCP config — a file path or inline JSON — handed to the CLI (`--mcp-config`). */
  mcp_config?: string;
  /** OpenCode agent name. */
  agent?: string;
  /** Local path or URL to another workflow, run as a nested sub-run. */
  workflow?: string;
  /** Var overrides passed to the nested workflow referenced by `workflow`. */
  vars?: Record<string, string>;
};

/** "45s", "3m 12s", "1h 05m" — mirrors formatDuration in lib/utils.ts. */
function formatSeconds(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Thrown when a step exceeds its timeout_seconds limit. Exit code: 3. */
export class TimeoutError extends Error {
  readonly exitCode = 3;
  constructor(stepName: string, seconds: number) {
    super(`Step "${stepName}" timed out after ${formatSeconds(seconds)}`);
    this.name = "TimeoutError";
  }
}
