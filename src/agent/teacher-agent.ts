import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentRequestUpdate, AgentTool, PrepareRequestContext } from "@earendil-works/pi-agent-core";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import { providerEventObserver } from "./provider-events.ts";
import {
	createAssistantMessageEventStream,
	createInitialSystemMessage,
	toToolDeclaration,
	type Api,
	type AssistantMessage,
	type Model,
	type StreamFunction,
	type Usage,
} from "@earendil-works/pi-ai";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { APP_IDENTITY, type PiEngine } from "./models.ts";
import { effectivePromptSegments } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProberTools,
	createTeacherTools,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, isPluginProblemPoseAcknowledgment, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { makeNarrationGuard, narrationGuardApplies, SEND_TO_USER_DELIVERY_RULE } from "./narration-guard.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { QUESTION_TOOLS, TOGGLEABLE_TOOLS, type EnabledTools } from "../core/pending.ts";
import type { PluginToolContext } from "../core/plugins.ts";
import { toLlmMessages, nativeInputCause, PRACTICE_PROBLEM_TOOL } from "../core/native-messages.ts";
import type { ChatGPTRequestCycle } from "./chatgpt-request-cycle.ts";
import { usageWasAdmitted } from "./subscription-request-cycle.ts";
import { withRequestFingerprint } from "./request-fingerprint.ts";
import type { QuestionType, RequestFingerprint } from "../core/contracts.ts";
import { sharedHandoffMessages, sharedHandoffSupported, type AgentLoadout } from "./shared-handoff.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";

/**
 * The two teaching-side agents (docs/archive/probe-teach-split.md): the PROBER and
 * the TEACHER. Same transcript, different prompts and tool sets; the
 * chat-handler constructs ONE per request off the transcript's seam
 * (probe_done = teacher) — the STATELESS per-turn engine (docs/
 * docs/archive/pi-engine-swap.md §2): the persisted record is the source of truth, the
 * agent is rebuilt from it every POST and discarded at turn end.
 *
 * Engines are injectable so tests can pass a scripted faux engine and drive
 * deterministic lessons (see tests/chat-flow.test.ts).
 *
 * System prompts are COMPOSED per agent: system-prompt.md (the shared base:
 * agent, voice, philosophy, accuracy) + every numeric-prefix fragment in
 * that agent's directory (src/agent/prompts/prober/ or
 * src/agent/prompts/teacher/), in sorted filename order, then the shared/
 * fragments as a trailing appendix (question tools, learner files,
 * formatting) — the 2026-09-27 reorder: the agent's job and method lead,
 * the mechanics trail. Joined with `---` separators.
 *
 * ONLY numeric-prefix files load — the loader enforces the convention, so
 * non-fragment documentation (README.md, …) can live in the directories
 * without ever leaking into the model's prompt.
 */

/** Which agent's prompt directory to compose. Practice (2026-10-04)
 *  composes ONLY its own directory — see prompt-segments.ts. */
export type AgentKind = "prober" | "teacher" | "practice";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them.
 * New builtin names must join this catalog; actual turn tools are reserved too. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, "probe_done", "read", "ls", "find", "grep",
	"plan_init", "list_sessions", "list_propositions", "problem", "conclude", sendToUserTool.name,
] as const);

// P2 (2026-09-19): segment discovery + override resolution live in ONE
// canonical place now — src/store/prompt-overrides.ts (listSourceSegments
// mirrors this loader's rules, shared/ included). The agent imports it for
// the static-file seam; the local fragment discovery helpers are retired.

/** Exported for tests: assert what composes into the model's prompt.
 *  Composition order: shared base → shared/ fragments (both agents, the
 *  sources-v1 seam for cross-agent doctrine) → the agent's own fragments.
 *
 *  P2 reconciliation (2026-09-19): composition is DELEGATED to the store
 *  module's effectivePromptSegments — one canonical segment-discovery
 *  rule (its listSourceSegments mirrors this loader's, now including
 *  shared/) — so per-segment OVERRIDES ride the same path: a segment
 *  whose switch is ON and whose override file exists composes the
 *  override text instead of the source. `switches` is the settings
 *  record's agent.prompts map (absent key = off), threaded per turn via
 *  AgentBuildOptions.promptSwitches; a switches-less call composes pure
 *  source (byte-identical to the pre-refactor loader — pinned in
 *  tests/prompt-overrides.test.ts). Overrides are a static-file read
 *  through config paths, not request state — the store import carries no
 *  chat/job machinery. */
export function composeInstructions(kind: AgentKind, switches?: Record<string, boolean>): string {
	const segments = effectivePromptSegments(kind, switches ?? {});
	return segments
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

// The switch-free source composition, cached per kind (module-load once).
// With promptSwitches provided, baseAgentOptions composes FRESH per turn —
// an override file written while its switch is ON must flip the next
// turn's composition; the cache serves only the switches-less path.
const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
};

// Money channel (wave 4): the chat-handler passes a per-turn collector;
// every model call's usage lands in the chat record's turns log
// (ChatStore.appendTurnUsage). The narrow param keeps the seam honest.
// The optional fingerprint (cache-miss diagnostics) describes the request
// that produced this usage; absent where the engine cannot observe its body.
export type StepUsageCollector = (usage: Usage, request?: RequestFingerprint) => void;

/** Per-request construction options (the handler wires all of these). */
export interface AgentBuildOptions {
	projectContext?: string;
	/** Model + stream function — the handler injects the session's
	 *  conversation engine; tests inject a scripted faux engine. */
	engine: PiEngine;
	callPurpose?: { background: boolean };
	requestCycle?: ChatGPTRequestCycle;
	/** The initial transcript, as pi messages (the record IS agent state). */
	messages?: AgentMessage[];
	/** Money channel: one call per model request. */
	onUsage?: StepUsageCollector;
	/** Append-only reference updates before each already-scheduled internal
	 * model call. Does not schedule an extra call or interrupt live output. */
	contextUpdates?: (messages: readonly AgentMessage[]) => AgentMessage[];
	/** Validate the actual selected context after prepared/queued messages
	 * join, before dispatch. Throws through the SDK's normal failed-response
	 * lifecycle, never through the conversion seam. */
	validateContext?: (messages: readonly AgentMessage[]) => void;
	/** Tests may pass a bare tool registry to drive deterministic flows.
	 *  An explicit registry is NEVER toggle-filtered — the caller owns it. */
	tools?: Record<string, AgentTool<any>>;
	/** Server-owned per-turn resolver. Additive only; explicit tools test overrides
	 * bypass contributions entirely. No conversation identity means no factory call. */
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	/** The resolved per-user tool toggles (core/pending EnabledTools — the
	 *  2026-09-19 P2 bridge: Platform's chat-handler passes
	 *  effective.agent.tools; the factories drop any tool explicitly false.
	 *  THE DEFINITIVE toggleable set is TOGGLEABLE_TOOLS (job tools only);
	 *  the filtering is generic, but writes validate against the list). */
	toolToggles?: EnabledTools;
	/** The lesson's effective question type (core/question-type.ts): the
	 *  teacher's quizzing tools ("mcq" quiz, "saq" explain, "mixed" both).
	 *  Absent = the toolToggles mechanic. The prober and the practitioner
	 *  never read it. */
	questionType?: QuestionType;
	/** The lesson's question type as it stands now (a change applies from the
	 *  tutor's next question). Read before every model call of
	 *  a teacher run; when it differs from the type in use, the teacher's
	 *  request is rebuilt exactly as a fresh run would build it — quizzing
	 *  tools, prompt (`projectContextFor`) and, under the shared handoff, the
	 *  update — and nothing changes while it does not. Teacher only. */
	liveQuestionType?: {
		current: () => QuestionType;
		projectContextFor: (questionType: QuestionType) => string;
	};
	/** Cram lessons (core/cram.ts): the teacher also tracks the problem set
	 *  (problem_list / problem_start / problem_done — core/lesson-tracking.ts). */
	cram?: boolean;
	/** Per-segment system-prompt override SWITCHES (the settings record's
	 *  agent.prompts map, absent key = off — same keys the settings routes
	 *  and effectivePromptSegments use). Provided → the prompt composes
	 *  fresh per turn, honoring enabled overrides (switch on + file
	 *  exists); absent → the cached pure-source composition. */
	promptSwitches?: Record<string, boolean>;
	/** Native conversation identity: the existing persisted chat id, reused
	 * across reconstructed prober, teacher, and practice Agents.
	 * Debug: when set AND LH_PROVIDER_EVENTS=1, raw provider stream events
	 *  (pre-normalization) append to data/debug/provider-events/
	 *  <chatId>.jsonl via providerEventObserver — the GLM-truncation /
	 *  DeepSeek-id incident layer. Absent or env-off → no observer. */
	chatId?: string;
	/** SHARED HANDOFF PREFIX (opt-in, Settings → General; shared-handoff.ts): the
	 *  teacher keeps the prober's request prefix, so it needs the prober's loadout —
	 *  its tool registry and the project context its prompt was composed with. Only
	 *  the teacher reads it, and only on a model that takes mid-conversation system
	 *  messages and tool changes; absent, the teacher's request is today's. */
	sharedHandoff?: {
		proberTools: AgentTool<any>[];
		proberProjectContext?: string;
	};
}

/**
 * The turn's question-stop rule (docs/archive/pi-engine-swap.md §2; Wave A
 * 2026-09-26, owner Option A): a question tool call (quiz /
 * ask_user_question) that RESOLVED — its synthetic "question posed" result
 * is not an error — ends the run: the learner's answer arrives as the next
 * POST. A call that FAILED authoring validation (error result) must NOT
 * stop the run — the model retries within the same turn, exactly the old
 * InvalidToolInputError semantics.
 *
 * Question results also carry terminate: true (tool-execute's
 * questionResult), so single-question batches stop natively at the pi
 * loop's own batch check; this finishTurn hook (0.87.1 rename of
 * shouldStopAfterTurn) is the
 * belt-and-suspenders HALF for the mixed batch (a question + other calls
 * in one message) that terminate-only semantics would let run on — the
 * learner cannot answer while a turn is in flight (per-chat 409), so a
 * cleanly-posed question MUST always end the turn. Practice's problem pose
 * has the same wait-for-the-learner contract, including mixed output/problem
 * batches; failed poses must still retry. Prober's `probe_done` has the same
 * clean-stop contract: once `probe_done` concludes cleanly (`!isError` and
 * `details.ok !== false`), the turn ends immediately so the queued handoff
 * steer wakes the teacher without a redundant closing turn. A batch with
 * only refused or errored `probe_done` calls can still retry; any matching
 * clean result has already concluded the probe. maxTurns is gone
 * (owner ruling 2026-09-25: no maximum-agent-turns net on the teaching
 * turn).
 */
function makeQuestionStopper(kind: AgentKind) {
	return (context: {
		message: { content: Array<{ type: string; id?: string; name?: string }> };
		toolResults: Array<{ toolCallId: string; isError?: boolean; details?: unknown }>;
	}): boolean => {
		const questionCalled = new Set<string>();
		const probeDoneCalled = new Set<string>();
		for (const c of context.message.content) {
			if (c.type !== "toolCall" || c.name === undefined || c.id === undefined) continue;
			if ((QUESTION_TOOLS as readonly string[]).includes(c.name) || (kind === "practice" && c.name === PRACTICE_PROBLEM_TOOL)) {
				questionCalled.add(c.id);
			} else if (kind === "prober" && c.name === "probe_done") {
				probeDoneCalled.add(c.id);
			}
		}
		if (questionCalled.size === 0 && probeDoneCalled.size === 0) return false;
		const resultsById = new Map(context.toolResults.map((result) => [result.toolCallId, result]));
		const allQuestionsClean = questionCalled.size > 0 && [...questionCalled].every((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError;
		});
		const anyProbeDoneClean = [...probeDoneCalled].some((id) => {
			const result = resultsById.get(id);
			return result !== undefined && !result.isError && (result.details as { ok?: unknown } | null | undefined)?.ok !== false;
		});
		return allQuestionsClean || anyProbeDoneClean;
	};
}

function isEmptyLengthResponse(message: AssistantMessage): boolean {
	if (message.stopReason !== "length") return false;
	return !message.content.some(
		(block) =>
			block.type === "toolCall" ||
			(block.type === "text" && block.text.trim().length > 0),
	);
}

function emptyLengthErrorMessage(model: Model<Api>): string {
	// The engine's model metadata is not necessarily the limit used by the
	// provider for this call (custom endpoint pins can change mid-run).
	const customGuidance = model.provider === CUSTOM_PROVIDER.id
		? " Check the model's maximum output in Settings → Providers → Custom endpoint."
		: "";
	return `The model hit an output limit before this response produced a reply. Lower the thinking level if supported.${customGuidance} If Retry isn't available, send a new message to continue.`;
}

function normalizeEmptyLengthResponse(message: AssistantMessage, model: Model<Api>): AssistantMessage {
	if (!isEmptyLengthResponse(message)) return message;
	return {
		...message,
		stopReason: "error",
		errorMessage: emptyLengthErrorMessage(model),
	};
}

/**
 * Guard foreground turns against silent empty length-truncated responses
 * (issue #642): when a model spends its entire output budget on thinking
 * (or emits no visible text and no tool calls) and stops with `length`,
 * surface it as a retryable provider error instead of ending the turn
 * silently. Partial visible text and truncated tool calls pass through
 * untouched (pi-agent-core handles truncated tool calls via error results).
 */
function guardEmptyLengthStream(streamFn: StreamFunction): StreamFunction {
	return (model, context, options) => {
		const output = createAssistantMessageEventStream();
		void (async () => {
			let terminal = false;
			try {
				const source = await streamFn(model, context, options);
				for await (const event of source) {
					if (event.type === "done") {
						terminal = true;
						const normalized = normalizeEmptyLengthResponse(event.message, model);
						output.push(
							normalized === event.message
								? event
								: { type: "error", reason: "error", error: normalized },
						);
					} else {
						if (event.type === "error") terminal = true;
						output.push(event);
					}
				}
				if (!terminal) {
					const final = await source.result();
					output.end(normalizeEmptyLengthResponse(final, model));
					return;
				}
			} catch (err) {
				if (!terminal) {
					const reason = options?.signal?.aborted ? "aborted" : "error";
					output.push({
						type: "error",
						reason,
						error: {
							role: "assistant",
							api: model.api,
							provider: model.provider,
							model: model.id,
							content: [],
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: reason,
							errorMessage: err instanceof Error ? err.message : String(err),
							timestamp: Date.now(),
						},
					});
				}
			} finally {
				output.end();
			}
		})();
		return output;
	};
}

/** Plugin additions to one agent's loadout: instructions after the builtin
 *  prompt and tools after the builtin registry — never a replacement. */
interface PluginLoadout {
	instructions: readonly string[];
	tools: readonly AgentTool<any>[];
}

/** The builtin registry as the model sees it: native read bound to the
 *  model, plus the kind/model-aware Claude output gate. */
function builtinToolsFor(kind: AgentKind, opts: AgentBuildOptions, tools: readonly AgentTool<any, any>[], model: PiEngine["model"]): AgentTool<any>[] {
	// Conditional registry inclusion, like the graph-tool gates: when
	// closed, neither the tool nor its usage instructions reach the model.
	// Match Claude across providers (including OpenRouter), not the API
	// transport. Explicit test registries remain caller-owned.
	return [
		...tools.map((tool) => tool.name === "read" && tool.execute === readTool.execute
			? { ...tool, execute: createReadTool(model).execute as AgentTool<any>["execute"] }
			: tool),
		...(sendToUserApplies(kind, model, opts.tools !== undefined)
			? [withArgumentHeal(sendToUserTool)]
			: []),
	];
}

/** Resolve one agent's additive plugin contributions. Explicit test
 *  registries bypass them; no conversation identity means no factory call. */
function pluginContributionsFor(
	kind: AgentKind,
	opts: AgentBuildOptions,
	builtinTools: readonly AgentTool<any>[],
	nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] },
) {
	const contributions = opts.tools === undefined && opts.chatId && opts.pluginContributions
		? opts.pluginContributions({ chatId: opts.chatId, agent: kind }, [...CONVERSATION_TOOL_NAMES, ...builtinTools.map(tool => tool.name)])
		: undefined;
	const questionLedger = contributions?.questionTypes?.length && opts.chatId
		? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists) : undefined;
	const problemTools = kind === "practice" && practice && opts.chatId
		? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes) : [];
	const loadout: PluginLoadout | undefined = contributions
		? { instructions: contributions.instructions, tools: [...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools] }
		: undefined;
	return { loadout, questionLedger };
}

/** An agent's model-facing loadout: the composed system prompt and the tool
 *  registry as the model sees it. One function for both the agent's own request
 *  and the shared handoff's rebuild of the prober's prefix, so they cannot drift. */
function agentLoadout(
	kind: AgentKind,
	opts: AgentBuildOptions,
	tools: readonly AgentTool<any, any>[],
	model: PiEngine["model"],
	projectContext: string | undefined,
	plugins?: PluginLoadout,
): AgentLoadout & { tools: AgentTool<any>[] } {
	const composedPrompt = opts.promptSwitches
		? composeInstructions(kind, opts.promptSwitches)
		: composedInstructions[kind]!;
	const builtinPrompt = narrationGuardApplies(kind, model, opts.tools !== undefined)
		? `${composedPrompt}\n\n---\n\n${SEND_TO_USER_DELIVERY_RULE}`
		: composedPrompt;
	// Never replace the builtin prompt or tools, or mutate an already-running Agent.
	const basePrompt = plugins?.instructions.length
		? [builtinPrompt, ...plugins.instructions].join("\n\n---\n\n")
		: builtinPrompt;
	return {
		systemPrompt: [basePrompt, projectContext].filter(Boolean).join("\n\n"),
		tools: [...builtinToolsFor(kind, opts, tools, model), ...(plugins?.tools ?? [])],
	};
}

/** The run's opening history: the shared handoff's layout when it applies,
 *  else none (pi seeds the leading system message from the loadout). */
function handoffSeed(kind: AgentKind, opts: AgentBuildOptions, history: readonly AgentMessage[], loadout: AgentLoadout, model: PiEngine["model"]): AgentMessage[] | null {
	if (kind !== "teacher" || !opts.sharedHandoff || !sharedHandoffSupported(model)) return null;
	// The prober's prefix as it was sent, plugin contributions included.
	const proberTools = opts.sharedHandoff.proberTools;
	const proberPlugins = pluginContributionsFor("prober", opts, builtinToolsFor("prober", opts, proberTools, model)).loadout;
	return sharedHandoffMessages(
		history,
		agentLoadout("prober", opts, proberTools, model, opts.sharedHandoff.proberProjectContext, proberPlugins),
		loadout,
	);
}

function baseAgentOptions(
	kind: AgentKind,
	opts: AgentBuildOptions,
	tools: AgentTool<any, any>[],
	/** The teacher's registry for another question type (the live swap). */
	retool?: (questionType: QuestionType) => AgentTool<any, any>[],
	nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] },
) {
	const { engine } = opts;
	const stopper = makeQuestionStopper(kind);
	const narrationGuard = narrationGuardApplies(kind, engine.model, opts.tools !== undefined);
	const narrationHooks = narrationGuard ? makeNarrationGuard() : undefined;
	// Bind native read and preserve the kind/model-aware Claude output gate
	// before resolving additive plugins. Explicit registries remain caller-owned.
	const { loadout: plugins, questionLedger } = pluginContributionsFor(kind, opts, builtinToolsFor(kind, opts, tools, engine.model), nodeExists, practice);
	const loadout = agentLoadout(kind, opts, tools, engine.model, opts.projectContext, plugins);
	// SHARED HANDOFF PREFIX (opt-in): the teacher's history leads with the
	// prober's system message and carries its own as a mid-conversation
	// update; null (unsupported model, no concluded probe, compacted past the
	// handoff) keeps today's request exactly.
	const handoff = handoffSeed(kind, opts, opts.messages ?? [], loadout, engine.model);
	// The live question type: before each model call of a teacher run,
	// re-resolve the lesson's type; on a change, rebuild the
	// request's system messages and executable tools exactly as a fresh run
	// would (the record never holds system messages, so the history is every
	// non-system message). Unchanged → no update, the request is untouched.
	// Plugin contributions are resolved once per run and carried unchanged.
	let questionTypeInUse = opts.questionType;
	const questionTypeSwap = (request: PrepareRequestContext): AgentRequestUpdate | undefined => {
		if (!retool || !opts.liveQuestionType) return undefined;
		const next = opts.liveQuestionType.current();
		if (next === questionTypeInUse) return undefined;
		questionTypeInUse = next;
		const nextOpts = { ...opts, questionType: next, projectContext: opts.liveQuestionType.projectContextFor(next) };
		const nextLoadout = agentLoadout(kind, nextOpts, retool(next), request.model, nextOpts.projectContext, plugins);
		const history = request.context.messages.filter((m) => m.role !== "system");
		const leading = createInitialSystemMessage(nextLoadout.systemPrompt, nextLoadout.tools.map(toToolDeclaration));
		const messages = handoffSeed(kind, nextOpts, history, nextLoadout, request.model) ?? [...(leading ? [leading] : []), ...history];
		return { context: { messages, tools: nextLoadout.tools } };
	};
	// Debug recorder: raw provider events when
	// LH_PROVIDER_EVENTS=1 and the caller handed a chatId; undefined is
	// the normal no-observer path (tests, env-off).
	const providerEvents = opts.chatId ? providerEventObserver(opts.chatId, kind) : undefined;
	const seenInputs = new Set((opts.messages ?? []).map((m) => (m as { id?: string }).id).filter(Boolean));
	// Cache-miss diagnostics: the fingerprint of the call in flight, handed
	// to onUsage with that call's usage. Calls are sequential per agent; each
	// call clears it first so a fingerprint never outlives its own request.
	let requestFingerprint: RequestFingerprint | undefined;
	const chatId = opts.chatId;
	const streamFn: typeof engine.streamFn = opts.onUsage && chatId
		? (model, context, options) => {
			requestFingerprint = undefined;
			return withRequestFingerprint(chatId, (fingerprint) => { requestFingerprint = fingerprint; }, () => engine.streamFn(model, context, options));
		}
		: engine.streamFn;
	const agent = new Agent({
		identity: APP_IDENTITY,
		sessionId: opts.chatId,
		initialState: {
			// With a shared handoff the history already leads with the prober's
			// system message, so pi seeds none from this prompt (it still
			// executes exactly the teacher's tools; their declarations ride the
			// update, so pi's own tool-change check finds nothing to add).
			systemPrompt: loadout.systemPrompt,
			model: engine.model,
			thinkingLevel: engine.level,
			tools: loadout.tools,
			messages: handoff ?? opts.messages ?? [],
		},
		streamFn: guardEmptyLengthStream(streamFn),
		...(providerEvents ? { onProviderStreamEvent: providerEvents } : {}),
		// Narration-marked thinking is not learner-facing delivery. The
		// paired hooks track successful output before allowing its question.
		// Both policies share the SDK hook: preserve delivered-prose tracking
		// and exact plugin occurrence binding rather than overwriting either.
		...(questionLedger || narrationHooks ? {
			...narrationHooks,
			beforeToolCall: async (context: import("@earendil-works/pi-agent-core").BeforeToolCallContext) => {
				const guarded = await narrationHooks?.beforeToolCall?.(context);
				if (guarded?.block) return guarded;
				questionLedger?.validatedCall(context);
				return undefined;
			},
		} : {}),
		// 0.87.1: shouldStopAfterTurn → finishTurn. Same call point (after
		// tool results attach, before turn_end) and `{ action: "end" }` still
		// exits BEFORE the steering poll — the parked-marker stranding our
		// Wave C registerLiveAgent-before-runPiTurn design depends on.
		// undefined preserves normal scheduling (the old boolean false).
		finishTurn: (turn) => (turn.toolResults.some(result => questionLedger?.isAcknowledgment(result) || (kind === "practice" && isPluginProblemPoseAcknowledgment(result))) || stopper(turn) ? { action: "end" } : undefined),
		// Wave C (2026-09-26, owner correction same day): markers handed to a
		// live run drain from pi's STEERING queue — the lesson loop is one
		// continuous teach→quiz→teach run, so delivery must inject at turn
		// boundaries INSIDE the run, not wait for it to stop (follow-ups).
		// "all" joins every handed marker at one boundary, matching the idle
		// wake's carry-everything semantics (the default "one-at-a-time"
		// would spend one teacher turn per marker).
		steeringMode: "all",
		// Wave B (owner-approved 2026-09-26): the model-facing conversion is
		// THE app seam — markers flatten to their canonical user text
		// (HANDOFF_TEXT / steer text, all single-sourced),
		// UI-only markers (plan-block) drop, the app's id fields strip, and
		// an abort's dangling question call gets its INTERRUPTED result. It
		// must never throw (pi's convertToLlm contract).
		convertToLlm: toLlmMessages,
		...(opts.contextUpdates ? { prepareNextTurnWithContext: ({ context }: { context: { messages: AgentMessage[] } }) => {
			const messages = opts.contextUpdates!(context.messages);
			return messages.length ? { messages } : undefined;
		} } : {}),
		prepareRequest: (prepared) => {
			const update = questionTypeSwap(prepared);
			const request = update?.context ? { ...prepared, context: update.context } : prepared;
			if (opts.callPurpose) {
				let learner = false, automatic = false;
				const messages = request.context.messages;
				for (const message of messages) {
					const id = (message as { id?: string }).id;
					const cause = nativeInputCause(message, messages.slice(0, messages.indexOf(message)));
					if (cause === "neutral") continue;
					if (id && seenInputs.has(id)) continue;
					if (id) seenInputs.add(id);
					if (cause === "learner" && id) learner = true;
					else automatic = true; // missing/unrecognized identity never grants foreground
				}
				if (automatic) opts.callPurpose.background = true;
				else if (learner) opts.callPurpose.background = false;
			}
			opts.requestCycle?.prepare(request);
			try { opts.validateContext?.(request.context.messages); }
			catch (error) {
				opts.requestCycle?.rejectLocalRequest();
				throw error;
			}
			return update;
		},
	});
	questionLedger?.bind(agent);
	if (opts.onUsage) {
		agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && event.message.role === "assistant" && "usage" in event.message) {
				const request = requestFingerprint;
				requestFingerprint = undefined;
				// A cancelled call is not a billed step (partial/estimated
				// usage on an aborted message is not money spent).
				if (event.message.stopReason === "aborted" || !usageWasAdmitted(event.message.usage) || (opts.requestCycle && !opts.requestCycle.acceptsUsage(event.message))) return;
				opts.onUsage!(event.message.usage, request);
			}
		});
	}
	return agent;
}

/**
 * The PROBER (agent A): the quizzing tool (quiz, or explain under free
 * recall — no nodeId either way) + ask + probe_done, lean on
 * probing doctrine. Its whole job is bracketing the learner's edge and
 * concluding with the assessment (probe_done) — which also queues the
 * handoff wake (see tools/probe.ts) and is the transcript seam the
 * handler keys teacher construction on.
 */
export function createProberAgent(ctx: ProberToolContext, opts: AgentBuildOptions) {
	return baseAgentOptions("prober", opts, Object.values(createProberTools(ctx, opts.toolToggles)));
}

/**
 * The TEACHER (agent B): enters at planning (the probe is already
 * concluded — its assessment is in the transcript), owns plan_init and the
 * full toolset (teach questions with validated nodeId, the map, research,
 * demos).
 */
export function createTeacherAgent(
	// Optional so tests can construct a bare mock-driven agent (no storage
	// wiring): without ctx the tools fall back to the validation-free
	// question set. The handler ALWAYS passes ctx (the composition root).
	ctx: TeacherToolContext | undefined,
	opts: AgentBuildOptions,
) {
	const tools = opts.tools ?? (ctx ? createTeacherTools(ctx, opts.toolToggles, opts.questionType, opts.cram) : bareQuestionTools());
	// The live question-type swap rebuilds the registry for the new type;
	// an explicit test registry is caller-owned and never swapped.
	const retool = !opts.tools && ctx
		? (questionType: QuestionType) => Object.values(createTeacherTools(ctx, opts.toolToggles, questionType, opts.cram))
		: undefined;
	return baseAgentOptions("teacher", opts, Object.values(tools), retool, ctx
		? nodeId => ctx.chatStore.getChat(ctx.chatId)?.tree?.nodes.some(node => node.id === nodeId) ?? false
		: undefined);
}

/** The bare teach question set (tests, bare agents): quiz with the shared
 *  authoring refinement (quizInputProblems, run in execute — returns an
 *  invalidInputResult isError result the model retries on, pi 1.0
 *  convention) but NO per-session nodeId check (no record to read),
 *  plus ask. */
export function bareQuestionTools(): Record<string, AgentTool<any>> {
	// A typed const (not an inline literal): the specific AgentTool typing
	// gives execute its precise Static input; heterogeneous records take
	// AgentTool<any>, whose loose Static would smudge it to unknown.
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	// healToolRecord (owner, 2026-10-09 — the whitehead generalization):
	// the bare quiz carried NO prepareArguments at all — not even the
	// options-unwrap; now it gets the full standard heal like every tool.
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

/**
 * The PRACTITIONER (practice sessions, owner design 2026-10-04): built
 * from turn 1 of a kind:"practice" session — no prober→teacher split,
 * no plan tools, no question tools. Its ENTIRE registry is
 * problem + conclude (tools/practice.ts); the doctrine prompt
 * (prompts/practice/) carries the method. A successful problem pose ends
 * the run, natively for a problem-only batch and via the shared stop hook
 * for a mixed batch (including caller-injected legacy output tools).
 * Practice uses ordinary final prose, not the explicit output tool.
 */
export function createPracticeAgent(ctx: PracticeToolContext, opts: AgentBuildOptions) {
	// Explicit test registries bypass all builtin construction and contributions.
	if (opts.tools !== undefined) return baseAgentOptions("practice", opts, Object.values(opts.tools));
	const gate = createPracticeGate(ctx);
	return baseAgentOptions("practice", opts, Object.values(practiceTools(ctx, gate)), undefined, undefined, { gate, graphNodes: ctx.graphNodes });
}

export type ProberAgent = ReturnType<typeof createProberAgent>;
export type TeacherAgent = ReturnType<typeof createTeacherAgent>;
export type PracticeAgent = ReturnType<typeof createPracticeAgent>;
export type TeachingAgent = ProberAgent | TeacherAgent | PracticeAgent;

