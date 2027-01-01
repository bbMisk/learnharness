import type { LhMessage } from "./native-messages.ts";
import { projectView } from "./view.ts";
import type { EffectiveModelSpec } from "./settings-resolution.ts";
import { THINKING_LEVELS } from "./chatgpt-models.ts";
import { isOneOf, isRecord, recordOr } from "./guards.ts";

export interface SideMessage {
	role: "user" | "assistant";
	content: string;
}
export interface SideSnapshot {
	context: string;
	truncated: boolean;
	model: EffectiveModelSpec;
}
export type SideFrame = { type: "delta"; text: string } | { type: "done" } | { type: "error"; error: string };
export const SIDE_CONTEXT_LIMIT = 200_000;


/** Error pages from a restarting host need not be JSON. Keep their status
 * instead of replacing the transport failure with a browser parse error. */
export function parseSideJSONResponse(text: string, status: number): unknown {
	const fallback = `The side tutor returned an unreadable response (HTTP ${status}). Try again.`;
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error(fallback);
	}
	if (status < 200 || status >= 300) throw new Error(isRecord(body) && typeof body.error === "string" ? body.error : fallback);
	return body;
}

/** A learner-visible snapshot, never a raw tool transcript. In particular,
 * unanswered quizzes' answer keys, explain commitments, practice solutions,
 * agent reasoning, file contents, and private instructions stay out. */
export function sideLessonContext(messages: readonly LhMessage[], title: string): { context: string; truncated: boolean } {
	const blocks: string[] = [];
	for (const message of projectView(messages)) {
		for (const part of message.parts) {
			if (part.type === "text" && typeof part.text === "string") {
				blocks.push(`${message.role === "user" ? "Learner" : "Teacher"}:\n${part.text}`);
				continue;
			}
			if (part.state === "output-error" || !isRecord(part.input)) continue;
			if (["tool-quiz", "tool-probe", "tool-explain", "tool-recall", "tool-ask_user_question"].includes(part.type)) {
				const input = part.input;
				if (typeof input.question === "string") blocks.push(`Question:\n${input.question}`);
				if (typeof input.context === "string") blocks.push(input.context);
				if (Array.isArray(input.options)) {
					const labels = input.options.flatMap((v) =>
						typeof v === "string" ? [v] : isRecord(v) && typeof v.label === "string" ? [v.label] : [],
					);
					if (labels.length) blocks.push(labels.map((v) => `- ${v}`).join("\n"));
				}
				// Only the learner's own submitted words; no answer-key fields.
				if (isRecord(part.output)) {
					for (const key of ["text", "thinking", "readingThinking", "note", "other"] as const) {
						if (typeof part.output[key] === "string") blocks.push(`Learner (${key}): ${part.output[key]}`);
					}
				}
			} else if (part.type === "tool-problem" && typeof part.input.statement === "string") {
				blocks.push(`Practice problem:\n${part.input.statement}`);
			}
		}
	}
	const text = blocks.join("\n\n");
	const truncated = text.length > SIDE_CONTEXT_LIMIT - title.length - 100;
	const budget = Math.max(0, SIDE_CONTEXT_LIMIT - title.length - 100);
	return { context: `Lesson: ${title}\n\n${truncated ? "[Earlier lesson text omitted.]\n\n" : ""}${text.slice(-budget)}`, truncated };
}

function parseSideModel(raw: unknown): EffectiveModelSpec | null {
	const { provider, id, thinkingLevel } = recordOr(raw);
	if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) return null;
	return thinkingLevel === undefined || isOneOf(THINKING_LEVELS, thinkingLevel) ? (raw as EffectiveModelSpec) : null;
}

function parseSideMessage(raw: unknown, index: number): SideMessage | null {
	const role = index % 2 === 0 ? "user" : "assistant";
	const { role: given, content } = recordOr(raw);
	return given === role && typeof content === "string" && content.trim() && content.length <= 20_000 ? { role, content } : null;
}

/** Side history is plain text with no client-supplied system/tool roles:
 * 1 to 40 messages, alternating from the learner and ending with them. */
export function parseSideRequest(raw: unknown): { snapshot: SideSnapshot; messages: SideMessage[] } | null {
	const { snapshot, messages: rows } = recordOr(raw);
	const { context, truncated, model: rawModel } = recordOr(snapshot);
	const model = parseSideModel(rawModel);
	if (!model || typeof context !== "string" || context.length > SIDE_CONTEXT_LIMIT) return null;
	if (!Array.isArray(rows) || rows.length > 40 || rows.length % 2 === 0) return null;
	const messages = rows.map(parseSideMessage);
	return messages.every((message) => message !== null) ? { snapshot: { context, truncated: truncated === true, model }, messages } : null;
}
