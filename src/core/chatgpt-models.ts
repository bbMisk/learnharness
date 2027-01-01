import type { Model } from "@earendil-works/pi-ai";
import { isRecord, recordOr } from "./guards.ts";

/** Thinking levels the harness accepts; ChatGPT discovery maps "off" to "none". */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const wireLevel = (level: (typeof THINKING_LEVELS)[number]): string => (level === "off" ? "none" : level);

/** The thinking levels this account advertises for a model, or the known entry's. */
function thinkingOf(levels: unknown, template: Model<"openai-responses"> | undefined): Pick<Model<"openai-responses">, "reasoning" | "thinkingLevelMap"> | undefined {
	if (!Array.isArray(levels)) return template && { reasoning: template.reasoning, thinkingLevelMap: template.thinkingLevelMap };
	const advertised = levels.map((level) => recordOr(level).effort).filter((effort) => typeof effort === "string");
	const usable = THINKING_LEVELS.filter((level) => advertised.includes(wireLevel(level)));
	if (!template && advertised.length > 0 && usable.length === 0) return undefined;
	return {
		reasoning: advertised.some((level) => level !== "none"),
		thinkingLevelMap: Object.fromEntries(THINKING_LEVELS.map((level) => [level, usable.includes(level) ? wireLevel(level) : null])),
	};
}

/** One listed entry as a model, or undefined. A new ID needs real capability
 * metadata: incomplete entries never copy an unrelated model's capabilities. */
function projectEntry(entry: Record<string, unknown>, id: string, template: Model<"openai-responses"> | undefined): Model<"openai-responses"> | undefined {
	const contextWindow = positive(entry.context_window) ? entry.context_window : template?.contextWindow;
	const input = Array.isArray(entry.input_modalities) ? entry.input_modalities.filter((v) => v === "text" || v === "image") : template?.input;
	const thinking = thinkingOf(entry.supported_reasoning_levels, template);
	if (!contextWindow || !input?.includes("text") || !thinking) return undefined;
	const { display_name: name } = entry;
	return {
		...template,
		...thinking,
		id,
		name: typeof name === "string" && name.trim() ? name : (template?.name ?? id),
		api: "openai-responses",
		provider: "chatgpt",
		baseUrl: "https://api.openai.com/v1",
		input: [...input],
		contextWindow,
		maxTokens: positive(entry.max_output_tokens) ? entry.max_output_tokens : (template?.maxTokens ?? 0),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

/** Account discovery owns availability and current capabilities. Pi's exact-ID
 * entry is only a fallback for older, sparse discovery responses, never an
 * allowlist. Unknown output limits use 0 internally (unknown), not a sibling's
 * guessed limit; subscription transport never sends max_output_tokens.
 * Ultra is orchestration, outside this harness's supported thinking levels. */
export function projectChatGPTModels(entries: unknown[], known: readonly Model<"openai-responses">[]) {
	const models = new Map<string, Model<"openai-responses">>();
	const fastTiers: Record<string, "priority" | "fast"> = {};
	for (const entry of entries) {
		if (!isRecord(entry) || entry.visibility !== "list" || entry.supported_in_api === false) continue;
		const { slug } = entry;
		if (typeof slug !== "string" || !slug || models.has(slug)) continue;
		const model = projectEntry(entry, slug, known.find((m) => m.id === slug));
		if (!model) continue;
		models.set(slug, model);
		const tiers = Array.isArray(entry.service_tiers) ? entry.service_tiers.map((tier) => recordOr(tier).id) : [];
		const tier = (["priority", "fast"] as const).find((id) => tiers.includes(id));
		if (tier) fastTiers[slug] = tier;
	}
	return { models: [...models.values()], fastTiers };
}
