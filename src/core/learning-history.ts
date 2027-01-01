/** Raw learning history, independent of any future review scheduler. */
import type { LhMessage } from "./native-messages.ts";
import { QUESTION_TOOLS } from "./pending.ts";
import { isOneOf, isRecord } from "./guards.ts";

export interface LearningEvent {
	version: 1;
	id: string;
	kind:
		| "question-posed"
		| "question-answered"
		| "practice-posed"
		| "practice-thinking"
		| "practice-concluded"
		| "practice-dismissed"
		| "learner-message";
	/** Original native-message time, not page exposure or active study time. */
	at: string | null;
	messageId: string;
	/** A question/problem instance. A future reusable card needs its own ID. */
	itemId?: string;
	tool?: string;
	/** Only explicit graph targets. Plan nodes occupy a separate namespace. */
	graphNodeIds: string[];
	planNodeId?: string;
	outcome?: string;
	/** Frozen question, answer, thinking or conclusion data as recorded. */
	payload: Record<string, unknown>;
}

function messageTime(timestamp: number): string | null {
	const date = new Date(timestamp);
	return Number.isFinite(timestamp) && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function answerOutcome(answer: Record<string, unknown>): string {
	if (answer.dismissed === true) return "dismissed";
	if (answer.dontKnow === true) return "dont-know";
	if (typeof answer.correct !== "boolean") return "ungraded";
	return answer.correct ? "correct" : "incorrect";
}

type Of<R extends LhMessage["role"]> = Extract<LhMessage, { role: R }>;
type Item = { itemId?: string; tool?: string; outcome?: string | undefined };

/** Replays messages on top of the facts already recorded. */
class LearningLog {
	readonly events: Map<string, LearningEvent>;
	private readonly calls = new Map<string, { name: string; input: Record<string, unknown> }>();
	/** Whether each call's newest result is an error. */
	private readonly failed: Map<string, boolean>;
	private readonly recordedConclusions = new Set<string>();
	/** The problem posed in these messages, and the one still open in the recorded history. */
	private activeProblem: string | undefined;
	private previousActive: string | undefined;

	constructor(previous: readonly LearningEvent[], messages: readonly LhMessage[]) {
		this.events = new Map(previous.map((event) => [event.id, event]));
		this.failed = new Map(messages.flatMap((message) => (message.role === "toolResult" ? [[message.toolCallId, message.isError]] : [])));
		for (const event of previous) this.recall(event);
	}

	private recall(event: LearningEvent): void {
		const { kind, itemId, tool } = event;
		if ((kind === "question-posed" || kind === "practice-posed") && itemId && tool) this.calls.set(itemId, { name: tool, input: event.payload });
		if (kind === "practice-posed") this.previousActive = itemId;
		if (kind !== "practice-concluded" && kind !== "practice-dismissed") return;
		this.recordedConclusions.add(event.messageId);
		if (itemId === this.previousActive) this.previousActive = undefined;
	}

	private add(message: LhMessage, kind: LearningEvent["kind"], payload: Record<string, unknown>, { itemId, tool, outcome }: Item = {}): void {
		// Thinking submissions share a problem: each message is its own event.
		const id = `${kind}:${kind === "practice-thinking" ? message.id : (itemId ?? message.id)}`;
		if (this.events.has(id)) return;
		const input = itemId ? this.calls.get(itemId)?.input : undefined;
		const targets = (tool === "problem" || kind.startsWith("practice-")) && Array.isArray(input?.target) ? input.target : [];
		this.events.set(id, {
			version: 1,
			id,
			kind,
			at: messageTime(message.timestamp),
			messageId: message.id,
			...(itemId ? { itemId } : {}),
			...(tool ? { tool } : {}),
			graphNodeIds: targets.filter((target): target is string => typeof target === "string"),
			...(typeof input?.nodeId === "string" ? { planNodeId: input.nodeId } : {}),
			...(outcome ? { outcome } : {}),
			payload: structuredClone(payload),
		});
	}

	assistant(message: Of<"assistant">): void {
		for (const block of message.content) {
			if (block.type !== "toolCall" || !isRecord(block.arguments)) continue;
			this.calls.set(block.id, { name: block.name, input: block.arguments });
			if (isOneOf(QUESTION_TOOLS, block.name) && !this.failed.get(block.id))
				this.add(message, "question-posed", block.arguments, { itemId: block.id, tool: block.name });
		}
	}

	toolResult(message: Of<"toolResult">): void {
		const call = message.isError ? undefined : this.calls.get(message.toolCallId);
		if (!call) return;
		const { toolCallId: itemId } = message;
		const tool = call.name;
		if (isOneOf(QUESTION_TOOLS, tool)) {
			const answer: unknown = message.details;
			if (isRecord(answer) && typeof answer.kind === "string" && typeof answer.questionText === "string")
				this.add(message, "question-answered", answer, { itemId, tool, outcome: answerOutcome(answer) });
		} else if (tool === "problem") {
			this.activeProblem = itemId;
			this.add(message, "practice-posed", call.input, { itemId, tool });
		} else if (tool === "conclude") this.conclude(message, call.input);
	}

	private conclude(message: Of<"toolResult">, input: Record<string, unknown>): void {
		const itemId = this.activeProblem ?? this.previousActive;
		this.activeProblem = undefined;
		if (!itemId || this.recordedConclusions.has(message.id)) return;
		const outcome = typeof input.outcome === "string" ? input.outcome : undefined;
		this.add(message, "practice-concluded", input, { itemId, tool: "conclude", outcome });
		if (itemId === this.previousActive) this.previousActive = undefined;
	}

	custom(message: Of<"custom">): void {
		const details: unknown = message.details;
		if (!isRecord(details) || typeof details.problemCallId !== "string") return;
		const itemId = details.problemCallId;
		if (message.customType === "practice-thinking") this.add(message, "practice-thinking", details, { itemId });
		if (message.customType !== "problem-dismissed") return;
		this.add(message, "practice-dismissed", details, { itemId, outcome: "dismissed" });
		this.activeProblem = undefined;
	}

	user(message: Of<"user">): void {
		const { content } = message;
		const text = typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		this.add(message, "learner-message", { text });
	}
}

/** Idempotent capture; previously recorded facts survive compaction and replay. */
export function mergeLearningEvents(previous: readonly LearningEvent[] | undefined, messages: readonly LhMessage[]): LearningEvent[] {
	if (previous !== undefined && !Array.isArray(previous)) throw new Error("Invalid learning history: expected an event array");
	const log = new LearningLog(previous ?? [], messages);
	for (const message of messages) {
		if (message.role === "assistant") log.assistant(message);
		else if (message.role === "toolResult") log.toolResult(message);
		else if (message.role === "custom") log.custom(message);
		else if (message.role === "user") log.user(message);
	}
	return [...log.events.values()];
}
