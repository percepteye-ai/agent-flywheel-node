// Type declarations for @percepteye/agent-flywheel. The package is plain
// JavaScript with zero dependencies; these describe its public surface for
// TypeScript. `test/types.test.js` checks every runtime export is declared.

/** How one executed tool call turned out. Never rounded up: unseen is `unknown`. */
export type ToolOutcome = "ok" | "failed" | "unknown";

/** One executed tool call, as `recordToolCall` takes it. */
export interface ToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  /** Say it when you know it; otherwise it is read from `error` / `result`. */
  outcome?: ToolOutcome;
  /** The HTTP status the call returned, when it was an HTTP call (100-599). */
  statusCode?: number;
  /** What the tool returned. Only entity ids are read out of it. */
  result?: unknown;
  error?: string | Error;
  errorClass?: string;
  latencyMs?: number;
  /** The id the model gave the call. */
  toolCallId?: string;
  /**
   * Whether THIS call changed nothing (`true`) or may have changed state
   * (`false`): the effect of the operation that ran, which a generic
   * dispatcher tool's name cannot say. Leave it out when you do not know.
   */
  readOnly?: boolean;
}

/** How one check the environment ran came out. */
export type CheckStatus =
  | "measured" | "unavailable" | "error" | "abstained" | "not_applicable";

/** One check the environment ran, as `recordCheck` takes it. */
export interface Check {
  id: string;
  status: CheckStatus;
  /** A measured check's number. */
  value?: number | null;
  basis?: string | null;
  required?: boolean | null;
  establishes?:
    | "action_taken" | "state_reached" | "output_matched"
    | "message_communicated" | "call_returned_without_error" | null;
}

/** The model a turn calls, shaped for an OpenAI-compatible client. */
export interface FlywheelModel {
  baseURL: string;
  /** Null when the endpoint needs your own key (`servedModelApiKey`). */
  apiKey: string | null;
  model: string | null;
}

/** What the model is sent, as an adapter reports it. */
export interface ModelInput {
  systemPrompt?: string;
  prompt?: string;
  historyMessages?: Array<{ role: string; content: unknown }>;
  provider?: string;
  model?: string;
  tools?: unknown[];
}

/** The turn or rollout an agent function runs, handed to it as `t`. */
export interface FlywheelTurn {
  /** The user's message, or the rollout's task. */
  readonly input: string;
  /** Set in a training rollout, null in a production turn. */
  readonly rolloutId: string | null;
  /** Set in a production turn, null in a rollout. */
  readonly turnId: string | null;
  readonly conversationId: string | null;
  /**
   * The model to call: in training, the checkpoint being trained (always
   * use it); in production, the approved model, or null to keep your own.
   */
  readonly model: FlywheelModel | null;
  /** Aborts when a rollout's lease is revoked or its deadline passes. */
  readonly signal: AbortSignal | undefined;
  /** The approved system prompt when a person approved one, otherwise `yours`. */
  systemPrompt(yours?: string): string;
  /** The tool descriptions approved with that prompt, or null. */
  readonly toolDescriptions: Readonly<Record<string, string>> | null;
  /** The approved description of tool `name` when one applies, otherwise `yours`. */
  toolDescription(name: string, yours?: string): string;
  /** Record one executed tool call. Returns whether it was recorded. */
  recordToolCall(call: ToolCall): boolean;
  /**
   * Record one check the environment ran on this rollout, as it lands; a
   * rollout cut off at its deadline still reports it. False in a production
   * turn; throws on a malformed row.
   */
  recordCheck(check: Check): boolean;
  /** Throws `ToolCallBlocked` when the call must not run. Adapters call it. */
  guardToolCall(name: string, args?: Record<string, unknown>): Promise<void>;
  /** Report the model's input, once per turn. Adapters call it. */
  observeModelInput(input: ModelInput): boolean;
  /**
   * Whether a model call or tool execution observed now is recorded on this
   * turn's model boundary (a production turn whose agent may upload model
   * content). Adapters and the model-client wrappers ask it first.
   */
  capturingModelContent(): boolean;
  /**
   * Record one model call (`operation: "chat"`) or tool execution
   * (`operation: "execute_tool"`) of this turn, as it happened. Adapters
   * call it. Observe only; returns whether it was recorded.
   */
  recordModelOperation(op: Record<string, unknown>): boolean;
}

/**
 * What an agent function returns: the answer, or the answer and its own
 * verdict on the task. In a rollout `success` is reported only when stated:
 * an answer alone says nothing about whether the task was done, and is
 * reported with no verdict. A function that throws is reported failed and
 * `entrypoint_error`, which is held out of training: return
 * `{ text, success: false }` for a task the model failed.
 */
export type AgentResult = string | { text: string; success?: boolean };

export interface FlywheelOptions {
  /** The agent's name in Mission Control. The key is bound to it. */
  agentId?: string;
  /** `pefw_...`; default PERCEPTEYE_API_KEY, then the key `login` stored. */
  apiKey?: string;
  controlPlaneUrl?: string;
  /**
   * The directory whose code is this agent (agent_code_sha256). Default
   * PERCEPTEYE_AGENT_CODE_ROOT, then the nearest project marker above the
   * entrypoint. A path that does not exist stops rollouts, saying so.
   */
  agentCodeRoot?: string;
  /** Default PERCEPTEYE_AGENT_MODE, then production. */
  mode?: "training" | "production";
  /** The framework the agent is built with, for its description. Default "custom". */
  framework?: string;
  /** False records nothing at all. */
  capture?: boolean;
  /** False leaves the system prompt alone. */
  applyPrompt?: boolean;
  /** False leaves the model alone. */
  applyModel?: boolean;
  /** False sends no description of the agent. */
  introspect?: boolean;
  describe?: unknown;
  rules?: string[];
  retentionTurns?: number;
  /** The key for an approved model served at an endpoint of your own. */
  servedModelApiKey?: string;
  logger?: {
    info?(message: string): void;
    warn?(message: string): void;
    error?(message: string): void;
  };
}

export interface TurnOptions {
  conversationId?: string;
  turnId?: string;
  /** Your own case or work-item id, for correlation only. */
  taskId?: string;
}

export interface ServeOptions {
  /** Stop after this many rollouts have finished. */
  maxRollouts?: number | null;
  signal?: AbortSignal | null;
}

export type ProductionOutcome =
  | "resolved" | "escalated" | "reopened" | "abandoned" | "thumbs_up" | "thumbs_down";
export type TurnFeedbackSignal =
  | "accepted" | "corrected" | "repeated" | "escalated" | "abandoned";

export interface OutcomeOptions {
  turnId?: string;
  conversationId?: string;
  episodeId?: string;
  value?: number;
  note?: string;
  occurredAt?: Date | string;
  outcomeId?: string;
}

export interface FeedbackOptions {
  turnId?: string;
  episodeId?: string;
  turnIndex?: number;
  occurredAt?: Date | string;
  feedbackId?: string;
}

export interface Flywheel {
  /** "training" or "production", as resolved; null when nothing registered. */
  readonly mode: "training" | "production" | null;
  /** Run one production turn through `fn` and return what it returns. */
  turn<R extends AgentResult>(
    input: string, fn: (t: FlywheelTurn) => Promise<R> | R, options?: TurnOptions,
  ): Promise<R>;
  /** Training: run the rollouts the control plane sends, until stopped. */
  serve(fn: (t: FlywheelTurn) => Promise<AgentResult> | AgentResult, options?: ServeOptions): Promise<void>;
  currentTurn(): FlywheelTurn | null;
  reportOutcome(outcome: ProductionOutcome, options?: OutcomeOptions): string | null;
  reportTurnFeedback(signal: TurnFeedbackSignal, options?: FeedbackOptions): string | null;
  /** Stop serving and send what is waiting (bounded). */
  close(): Promise<void>;
  /** The plugin's own handle, for diagnostics. */
  readonly plugin: unknown;
}

/** Build the flywheel for this process. */
export function flywheel(options?: FlywheelOptions, env?: Record<string, string | undefined>): Flywheel;
/** The turn or rollout the calling code is inside, or null. */
export function currentTurn(): FlywheelTurn | null;
/** Record a tool call against the current turn; a no-op (false) outside one. */
export function recordToolCall(call: ToolCall): boolean;
/** Record a check against the current rollout; a no-op (false) outside one. */
export function recordCheck(check: Check): boolean;
/** A tool call refused because its rollout's lease was revoked. */
export class ToolCallBlocked extends Error {}

// ── One-line model-client wrappers (observe only) ────────────────────────
/** Observe an `openai` client's Chat Completions and Responses calls; returns the same client. */
export function wrapOpenAI<T>(client: T): T;
/** Observe an `@anthropic-ai/sdk` client's Messages calls; returns the same client. */
export function wrapAnthropic<T>(client: T): T;
/** Observe an `@google/genai` client's content generation; returns the same client. */
export function wrapGemini<T>(client: T): T;

export class InvalidOutcome extends Error {}
export class InvalidFeedback extends Error {}
export const PRODUCTION_OUTCOMES: readonly ProductionOutcome[];
export const TURN_FEEDBACK_SIGNALS: readonly TurnFeedbackSignal[];

// ── The OpenClaw / DeepSeek Harness plugin entry ─────────────────────────
export const PLUGIN_ID: "agent-flywheel";
export const HOOK_NAME: "after_tool_call";
export const DESCRIBE_HOOK_NAME: "llm_input";
/** Register the plugin on a host's plugin API. Hosts call this; you need not. */
export function register(api: unknown, pluginConfig?: Record<string, unknown>,
  env?: Record<string, string | undefined>, host?: Record<string, unknown>): unknown;
declare const plugin: {
  id: "agent-flywheel";
  name: string;
  description: string;
  configSchema: unknown;
  register: typeof register;
};
export default plugin;
