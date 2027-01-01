/**
 * Fork-owned model picker preferences, favorites, model visibility/ordering,
 * and unified multi-account configuration (T3 Code-style model picker).
 *
 * Data model matches T3 Code:
 *  - `hiddenModels` (denylist per provider/account so newly released models appear automatically)
 *  - `modelOrder` (custom display order per provider/account)
 *  - `favorites` (ordered starred models)
 *  - `accounts` (one unified generic account list: name, accentColor, provider, provider-specific settings;
 *    the icon badge letter is derived directly from `name` + `accentColor`)
 *
 * Pure, browser-safe: no node builtins, no fs, no network.
 */
import { ANTIGRAVITY_PROVIDER, isAgentVersion, sanitizeLevels, sanitizeModelEntry } from "./contracts/antigravity.ts";
import { CLAUDE_CODE_PROVIDER } from "./contracts/claude-code.ts";
import { assertNever, isOneOf, isRecord, recordOr } from "./guards.ts";

const ACCOUNT_PROVIDER_SEP = "@";
export const CHATGPT_PROVIDER = "chatgpt";
export const DEFAULT_ACCOUNT_ID = "default";

const ACCOUNT_PROVIDER_KINDS = ["claude-code", "antigravity", "chatgpt"] as const;
export type AccountProviderKind = (typeof ACCOUNT_PROVIDER_KINDS)[number];

export const ACCOUNT_BADGE_COLORS = ["purple", "amber", "blue", "emerald", "rose", "cyan", "orange", "slate"] as const;

export type AccountBadgeColor = (typeof ACCOUNT_BADGE_COLORS)[number];

export interface FavoriteModel {
	provider: string;
	id: string;
}

export interface AntigravityAccountModel {
	id: string;
	name: string;
	levels: string[];
	defaultLevel?: string;
}

interface AccountIdentity {
	/** "default" for a provider's built-in primary instance, a slug for added instances, or the ChatGPT registration id. */
	id: string;
	/** User-facing display name; the 1-letter icon badge is derived from it. */
	name: string;
	accentColor: AccountBadgeColor;
	enabled: boolean;
}

export interface ClaudeCodeAccount extends AccountIdentity {
	provider: typeof CLAUDE_CODE_PROVIDER;
	/** CLAUDE_CONFIG_DIR (keeps .claude.json and .claude separate). Absent only on the default account. */
	settings: { configDir?: string };
}

export interface AntigravityAccount extends AccountIdentity {
	provider: typeof ANTIGRAVITY_PROVIDER;
	/** Isolated --app-data-dir plus what the last check found. Empty on the default account. */
	settings: { appDataDir?: string; models?: AntigravityAccountModel[]; agentVersion?: string; checkedAt?: string };
}

export interface ChatGPTAccount extends AccountIdentity {
	provider: typeof CHATGPT_PROVIDER;
	/** Linked OAuth registration id from electron/chatgpt.cjs. */
	settings: { registrationId?: string };
}

/** One account instance; `provider` decides which settings it carries. */
export type ProviderAccount = ClaudeCodeAccount | AntigravityAccount | ChatGPTAccount;

export interface ModelPickerConfig {
	version: 1;
	favorites: FavoriteModel[];
	/** Per provider/account hidden model IDs (denylist: absent = none hidden; newly added models show automatically). */
	hiddenModels: Record<string, string[]>;
	/** Per provider/account custom model order (IDs listed here appear first in order, followed by remaining models). */
	modelOrder: Record<string, string[]>;
	/** Unified generic account instances across ChatGPT, Claude Code, and Antigravity. */
	accounts: ProviderAccount[];
}

interface AccountStatusBase {
	providerId: string;
	badge: string;
	isDefault: boolean;
}

/** An account plus what the server can see of it right now. */
export type ProviderAccountStatus = AccountStatusBase &
	(
		| (ClaudeCodeAccount & { dirExists?: boolean })
		| (AntigravityAccount & { installed?: boolean; models?: number; problem?: string; signingIn?: true })
		| ChatGPTAccount
	);

export interface ModelPickerApiResponse {
	config: ModelPickerConfig;
	accounts: ProviderAccountStatus[];
	antigravityAvailable: boolean;
}

/** POST /api/model-picker bodies. */
export type AccountAction =
	| { action: "addAccount"; provider: AccountProviderKind; name: string; accentColor: AccountBadgeColor; settings: AccountFolder }
	| {
			action: "updateAccount";
			provider: AccountProviderKind;
			id: string;
			name?: string;
			accentColor?: AccountBadgeColor;
			enabled?: boolean;
			settings?: AccountFolder;
	  }
	| { action: "deleteAccount"; provider: AccountProviderKind; id: string }
	| { action: "checkAntigravityAccount" | "signInAntigravityAccount"; id: string };

/** The profile folder a CLI account runs in, under its provider's own name. */
export type AccountFolder = { configDir?: string } | { appDataDir?: string };

export interface CatalogProviderDisplayMeta {
	label: string;
	baseProvider: string;
	badge?: string;
	badgeColor?: AccountBadgeColor;
	accountId?: string;
}

export interface CatalogPickerPayload {
	favorites: FavoriteModel[];
	hiddenModels: Record<string, string[]>;
	modelOrder: Record<string, string[]>;
	providerMeta?: Record<string, CatalogProviderDisplayMeta>;
}

/** Read fork-attached `picker` metadata from a /api/models catalog payload without modifying upstream ModelCatalogResponse. */
export function readCatalogPicker(catalog: unknown): CatalogPickerPayload | undefined {
	const picker = recordOr(catalog).picker;
	return isRecord(picker) ? (picker as unknown as CatalogPickerPayload) : undefined;
}

export function isAccountProviderKind(value: unknown): value is AccountProviderKind {
	return isOneOf(ACCOUNT_PROVIDER_KINDS, value);
}

export function parseAccountProvider(provider: string): { base: string; accountId?: string } {
	const at = provider.indexOf(ACCOUNT_PROVIDER_SEP);
	if (at <= 0 || at === provider.length - 1) return { base: provider };
	return { base: provider.slice(0, at), accountId: provider.slice(at + 1) };
}

export function formatAccountProvider(base: string, accountId?: string): string {
	return accountId && accountId !== DEFAULT_ACCOUNT_ID ? `${base}${ACCOUNT_PROVIDER_SEP}${accountId}` : base;
}

export function providerIdForAccount(account: Pick<ProviderAccount, "provider" | "id">): string {
	return formatAccountProvider(account.provider, account.id);
}

export function baseProviderOf(provider: string): string;
export function baseProviderOf(provider: string | undefined): string | undefined;
export function baseProviderOf(provider: string | undefined): string | undefined {
	return provider ? parseAccountProvider(provider).base : undefined;
}

export const isChatGPTProvider = (provider: string | undefined): boolean => baseProviderOf(provider) === CHATGPT_PROVIDER;
export const isClaudeCodeProvider = (provider: string | undefined): boolean => baseProviderOf(provider) === CLAUDE_CODE_PROVIDER;
export const isAntigravityProvider = (provider: string | undefined): boolean => baseProviderOf(provider) === ANTIGRAVITY_PROVIDER;

/** The account half of an account-scoped provider id, when it belongs to `kind`. */
export function accountIdOf(kind: AccountProviderKind, provider: string | undefined): string | undefined {
	const parsed = parseAccountProvider(provider ?? "");
	return parsed.base === kind ? parsed.accountId : undefined;
}

export function isBadgeColor(value: unknown): value is AccountBadgeColor {
	return isOneOf(ACCOUNT_BADGE_COLORS, value);
}

/** Derive the single-character badge letter directly from the account's display name (matching T3 Code). */
export function badgeLetterFromName(name: string, fallbackIndex = 0): string {
	const match = /[a-z0-9]/i.exec(name.trim());
	return match ? match[0].toUpperCase() : String(fallbackIndex + 1);
}

export function defaultBadgeFor(name: string, index = 0): { badge: string; color: AccountBadgeColor } {
	return {
		badge: badgeLetterFromName(name, index),
		color: ACCOUNT_BADGE_COLORS[Math.abs(index) % ACCOUNT_BADGE_COLORS.length] ?? "purple",
	};
}

const isValidAccountId = (id: string): boolean => /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id);

export function slugifyAccountId(name: string, existing: Iterable<string> = []): string {
	const taken = new Set([...existing, DEFAULT_ACCOUNT_ID]);
	const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "account";
	if (!taken.has(slug)) return slug;
	// At most taken.size ids can collide, so this always ends.
	for (let i = 2; ; i++) {
		const candidate = `${slug.slice(0, 28 - String(i).length - 1)}-${i}`;
		if (!taken.has(candidate)) return candidate;
	}
}

const MAX_FAVORITES = 100;
const MAX_ACCOUNTS = 64;
const MAX_MODELS = 200;

function sanitizeString(raw: unknown, maxLen: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined;
	return trimmed.slice(0, maxLen);
}

/** Entries of an untrusted array: parsed, invalid ones dropped, first of each key kept. */
function sanitizeList<T>(raw: unknown, max: number, keyOf: (item: T) => string, parse: (item: unknown, index: number) => T | undefined): T[] {
	const out = new Map<string, T>();
	for (const item of Array.isArray(raw) ? raw : []) {
		const parsed = parse(item, out.size);
		if (parsed === undefined || out.has(keyOf(parsed))) continue;
		out.set(keyOf(parsed), parsed);
		if (out.size >= max) break;
	}
	return [...out.values()];
}

function sanitizeAccountModel(raw: unknown): AntigravityAccountModel | undefined {
	const value = recordOr(raw);
	const model = sanitizeModelEntry(value.id, value.name);
	if (!model) return undefined;
	const levels = sanitizeLevels(value.levels);
	const defaultLevel = levels.find((level) => level === value.defaultLevel);
	return { id: model.id, name: model.name, levels, ...(defaultLevel ? { defaultLevel } : {}) };
}

/** Provider ids never contain ":" (it separates provider from model). */
function sanitizeProviderId(raw: unknown): string | undefined {
	const provider = sanitizeString(raw, 128);
	return provider?.includes(":") ? undefined : provider;
}

export function sanitizeFavorites(raw: unknown): FavoriteModel[] {
	return sanitizeList(raw, MAX_FAVORITES, (f) => `${f.provider}:${f.id}`, (item) => {
		const entry = recordOr(item);
		const provider = sanitizeProviderId(entry.provider);
		const id = sanitizeString(entry.id, 256);
		return provider && id ? { provider, id } : undefined;
	});
}

export function sanitizeStringListMap(raw: unknown): Record<string, string[]> {
	// fromEntries defines own properties, so a "__proto__" key stays data.
	return Object.fromEntries(
		Object.entries(recordOr(raw)).flatMap(([rawProvider, rawIds]) => {
			const provider = sanitizeProviderId(rawProvider);
			const ids = sanitizeList<string>(rawIds, Infinity, (id) => id, (id) => sanitizeString(id, 256));
			return provider && ids.length > 0 ? [[provider, ids]] : [];
		}),
	);
}

/** Undefined for a malformed entry, and for an added CLI instance without its folder. */
function sanitizeAccount(raw: unknown, index: number): ProviderAccount | undefined {
	const a = recordOr(raw);
	const id = typeof a.id === "string" ? a.id.trim() : "";
	const name = sanitizeString(a.name, 80);
	if (!isAccountProviderKind(a.provider) || !isValidAccountId(id) || !name) return undefined;
	const accentColor = isBadgeColor(a.accentColor) ? a.accentColor : defaultBadgeFor(name, index).color;
	const identity = { id, name, accentColor, enabled: a.enabled !== false };
	const isDefault = id === DEFAULT_ACCOUNT_ID;
	const settings = recordOr(a.settings);
	switch (a.provider) {
		case CLAUDE_CODE_PROVIDER: {
			const configDir = sanitizeString(settings.configDir, 1024);
			if (!configDir && !isDefault) return undefined;
			return { ...identity, provider: a.provider, settings: configDir ? { configDir } : {} };
		}
		case ANTIGRAVITY_PROVIDER: {
			const appDataDir = sanitizeString(settings.appDataDir, 1024);
			if (isDefault) return { ...identity, provider: a.provider, settings: appDataDir ? { appDataDir } : {} };
			if (!appDataDir) return undefined;
			const { agentVersion, checkedAt } = settings;
			return {
				...identity,
				provider: a.provider,
				settings: {
					appDataDir,
					models: sanitizeList(settings.models, MAX_MODELS, (m) => m.id, sanitizeAccountModel),
					...(isAgentVersion(agentVersion) ? { agentVersion } : {}),
					...(typeof checkedAt === "string" && !Number.isNaN(Date.parse(checkedAt)) ? { checkedAt } : {}),
				},
			};
		}
		case CHATGPT_PROVIDER: {
			const registrationId = sanitizeString(settings.registrationId, 128) ?? (isDefault ? undefined : id);
			return { ...identity, provider: a.provider, settings: registrationId ? { registrationId } : {} };
		}
		default:
			return assertNever(a.provider);
	}
}

export function sanitizeModelPickerConfig(raw: unknown): ModelPickerConfig {
	const rec = recordOr(raw);
	return {
		version: 1,
		favorites: sanitizeFavorites(rec.favorites),
		hiddenModels: sanitizeStringListMap(rec.hiddenModels),
		modelOrder: sanitizeStringListMap(rec.modelOrder),
		accounts: sanitizeList(rec.accounts, MAX_ACCOUNTS, (a) => `${a.provider}:${a.id}`, sanitizeAccount),
	};
}

export function isModelHidden(config: Pick<ModelPickerConfig, "hiddenModels">, provider: string, id: string): boolean {
	return config.hiddenModels[provider]?.includes(id) === true;
}

export function isModelVisible(config: Pick<ModelPickerConfig, "hiddenModels">, provider: string, id: string): boolean {
	return !isModelHidden(config, provider, id);
}

/** Sort a provider's models according to the user's custom modelOrder; unordered/new models follow in original order. */
export function sortModelsByOrder<T extends { id: string }>(models: readonly T[], order: readonly string[] | undefined): T[] {
	const rank = new Map(order?.map((id, index) => [id, index]));
	const rankOf = (model: T) => rank.get(model.id) ?? order?.length ?? 0;
	return models.toSorted((a, b) => rankOf(a) - rankOf(b));
}

export function isModelFavorited(config: Pick<ModelPickerConfig, "favorites">, provider: string, id: string): boolean {
	return config.favorites.some((f) => f.provider === provider && f.id === id);
}

export function toggleFavorite(favorites: readonly FavoriteModel[], provider: string, id: string): FavoriteModel[] {
	const rest = favorites.filter((f) => f.provider !== provider || f.id !== id);
	return rest.length < favorites.length ? rest : [...favorites, { provider, id }];
}

/**
 * Compact pill/header label matching T3 Code style (e.g. "Gemini 4 Neon" → "4 Neon",
 * "Claude Opus 4.6" → "Opus 4.6", "GPT-6.2-Sol" → "GPT-6.2-Sol").
 */
export function shortModelLabel(id: string, name?: string): string {
	const raw = (name || id).trim();
	const stripped = raw.replace(/^(?:Google\s+Gemini|Gemini|Anthropic\s+Claude|Claude)\s+(?=\S)/i, "");
	return stripped || raw;
}
