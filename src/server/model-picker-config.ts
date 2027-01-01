/**
 * Fork-owned server surface for the T3-style model picker:
 *  - favorites, per-provider hiddenModels (denylist), custom modelOrder
 *  - one unified generic account system (`accounts: ProviderAccount[]`) across
 *    Claude Code (CLAUDE_CONFIG_DIR), Antigravity (--app-data-dir), and ChatGPT
 *  - /api/model-picker HTTP handler
 */
import fs from "node:fs";
import type { MutableModels } from "@earendil-works/pi-ai";

import { AntigravityMessage } from "../agent/antigravity/constants.ts";
import type { AntigravityHost } from "../agent/antigravity/host.ts";
import { checkAntigravityAgent, createAntigravityProvider } from "../agent/antigravity/provider.ts";
import { antigravityRuntimeForAccount, describeAgentError, stopAntigravityAccountRuntime } from "../agent/antigravity/runtime.ts";
import { createAntigravityStreamFunction } from "../agent/antigravity/stream.ts";
import { chatGPTConnected, chatGPTConnectedAccounts, chatGPTStatus } from "../agent/chatgpt-bridge.ts";
import { CLAUDE_CODE_PROVIDER } from "../agent/claude-code/constants.ts";
import { createClaudeCodeProvider } from "../agent/claude-code/provider.ts";
import { createClaudeCodeAccountStream } from "../agent/claude-code/stream.ts";
import { configureAccountProviderSync } from "../agent/models.ts";
import { AUTH_PROVIDER_KEYS, CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { ANTIGRAVITY_PROVIDER } from "../core/contracts/antigravity.ts";
import type { CatalogProvider } from "../core/contracts/models.ts";
import { NATIVE_SUBSCRIPTIONS } from "../core/contracts/subscriptions.ts";
import { antigravityHelpersOn, antigravitySwitchOn } from "../core/fork-config.ts";
import { assertNever, isRecord, recordOr } from "../core/guards.ts";
import {
	accountIdOf,
	badgeLetterFromName,
	baseProviderOf,
	CHATGPT_PROVIDER,
	DEFAULT_ACCOUNT_ID,
	defaultBadgeFor,
	formatAccountProvider,
	isAccountProviderKind,
	isBadgeColor,
	parseAccountProvider,
	providerIdForAccount,
	sanitizeFavorites,
	sanitizeStringListMap,
	slugifyAccountId,
	type AccountProviderKind,
	type AntigravityAccount,
	type CatalogProviderDisplayMeta,
	type ClaudeCodeAccount,
	type ModelPickerApiResponse,
	type ModelPickerConfig,
	type ProviderAccount,
	type ProviderAccountStatus,
} from "../core/model-picker-config.ts";
import { chatStore } from "../store/chats.ts";
import { managedAntigravityDir, managedClaudeCodeDir, modelPickerConfigStore, resolveAccountPath } from "../store/model-picker-config.ts";
import { antigravityAvailable, antigravityInstalled, mergeModels } from "./antigravity-config.ts";
import { claudeCodeAvailable } from "./claude-code-config.ts";
import { initAuthEnv } from "./keys.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";

/** An account whose agent is a local CLI with its own profile folder. */
type CliAccount = ClaudeCodeAccount | AntigravityAccount;
type AccountOf<K extends AccountProviderKind> = Extract<ProviderAccount, { provider: K }>;

/** What the last check or sign-in of an added Antigravity account left behind (memory only). */
type AccountCheckState = { message?: string | undefined; generation: number; signingIn: boolean };
const CHECK_STATES_KEY = Symbol.for("lh.antigravity.accountProblems");
function checkStates(): Map<string, AccountCheckState> {
	const g = globalThis as Record<symbol, Map<string, AccountCheckState> | undefined>;
	return (g[CHECK_STATES_KEY] ??= new Map());
}
function checkStateOf(accountId: string): AccountCheckState {
	const state = checkStates().get(accountId) ?? { generation: 0, signingIn: false };
	checkStates().set(accountId, state);
	return state;
}

function findAccount<K extends AccountProviderKind>(kind: K, id: string | undefined): AccountOf<K> | undefined {
	return modelPickerConfigStore.read().accounts.find((a): a is AccountOf<K> => a.provider === kind && a.id === id);
}

/** Added (non-default) CLI accounts; none of Antigravity's while its switch is off. */
function addedCliAccounts(): CliAccount[] {
	const added = modelPickerConfigStore.read().accounts.filter((a) => a.id !== DEFAULT_ACCOUNT_ID);
	return [
		...added.filter((a) => a.provider === CLAUDE_CODE_PROVIDER),
		...added.filter((a) => a.provider === ANTIGRAVITY_PROVIDER && antigravitySwitchOn()),
	] as CliAccount[];
}

function accountUsable(account: CliAccount | undefined): boolean {
	if (!account?.enabled) return false;
	return account.provider === CLAUDE_CODE_PROVIDER
		? Boolean(account.settings.configDir) && claudeCodeAvailable()
		: Boolean(account.settings.appDataDir) && antigravitySwitchOn() && antigravityInstalled();
}

export function claudeCodeProviderAvailable(provider: string): boolean {
	if (provider === CLAUDE_CODE_PROVIDER) return claudeCodeAvailable();
	return accountUsable(findAccount(CLAUDE_CODE_PROVIDER, accountIdOf(CLAUDE_CODE_PROVIDER, provider)));
}

export function antigravityProviderAvailable(provider: string): boolean {
	if (provider === ANTIGRAVITY_PROVIDER) return antigravityAvailable();
	return accountUsable(findAccount(ANTIGRAVITY_PROVIDER, accountIdOf(ANTIGRAVITY_PROVIDER, provider)));
}

export function antigravityProviderHelpersAllowed(provider: string): boolean {
	return antigravityHelpersOn() && antigravityProviderAvailable(provider);
}

function patchAntigravitySettings(accountId: string, patch: (settings: AntigravityAccount["settings"]) => AntigravityAccount["settings"]): void {
	modelPickerConfigStore.update((current) => ({
		accounts: current.accounts.map((a) =>
			a.provider === ANTIGRAVITY_PROVIDER && a.id === accountId ? { ...a, settings: patch(a.settings) } : a,
		),
	}));
}

function antigravityAccountHost(accountId: string): AntigravityHost {
	return {
		available: () => antigravityProviderAvailable(formatAccountProvider(ANTIGRAVITY_PROVIDER, accountId)),
		models: () => {
			const account = findAccount(ANTIGRAVITY_PROVIDER, accountId);
			return account && accountUsable(account) ? (account.settings.models ?? []) : [];
		},
		saveModels: (models) =>
			patchAntigravitySettings(accountId, (settings) => ({ ...settings, models: mergeModels(settings.models ?? [], models) })),
		isLessonKey: (key) => chatStore.getChat(key) !== null,
		helpersOn: antigravityHelpersOn,
	};
}

function createAccountProvider(account: CliAccount, folder: string) {
	const providerId = providerIdForAccount(account);
	if (account.provider === CLAUDE_CODE_PROVIDER) {
		return createClaudeCodeProvider(createClaudeCodeAccountStream(folder), providerId, `Claude Code (${account.name})`);
	}
	const host = antigravityAccountHost(account.id);
	const stream = createAntigravityStreamFunction({ runtime: () => antigravityRuntimeForAccount(account.id, folder), host: () => host });
	return createAntigravityProvider(stream, () => host.models(), providerId, `Antigravity (${account.name})`);
}

const registeredAccountProviders = new Map<string, string>(); // providerId → signature

/** Match Pi's registered providers to the enabled added accounts, rebuilding only what changed. */
function syncAccountProviders(models: MutableModels): void {
	const desired = new Map<string, { signature: string; account: CliAccount; folder: string }>();
	for (const account of addedCliAccounts()) {
		const raw = account.provider === CLAUDE_CODE_PROVIDER ? account.settings.configDir : account.settings.appDataDir;
		if (!account.enabled || !raw) continue;
		const folder = resolveAccountPath(raw);
		desired.set(providerIdForAccount(account), { signature: `${account.name}:${folder}`, account, folder });
	}
	for (const id of [...registeredAccountProviders.keys()]) {
		if (desired.has(id)) continue;
		models.deleteProvider(id);
		registeredAccountProviders.delete(id);
	}
	for (const [id, { signature, account, folder }] of desired) {
		if (registeredAccountProviders.get(id) === signature && models.getProvider(id)) continue;
		models.setProvider(createAccountProvider(account, folder));
		registeredAccountProviders.set(id, signature);
	}
}

export function extraAccountCatalogRows(): CatalogProvider[] {
	return addedCliAccounts().map((account) => ({ id: providerIdForAccount(account), envVar: "", keyPresent: accountUsable(account) }));
}

export function chatGPTCatalogRows(): CatalogProvider[] {
	const connected = chatGPTConnectedAccounts();
	if (connected.length <= 1) return [{ id: CHATGPT_PROVIDER, envVar: "", keyPresent: chatGPTConnected() }];
	return connected.map((account) => ({ id: formatAccountProvider(CHATGPT_PROVIDER, account.id), envVar: "", keyPresent: true }));
}

function defaultProviderLabel(base: string): string {
	switch (base) {
		case CHATGPT_PROVIDER: {
			const { accounts, activeId } = chatGPTStatus();
			const email = accounts.find((a) => a.id === activeId)?.email;
			return email ? `ChatGPT · ${email}` : "ChatGPT";
		}
		case CLAUDE_CODE_PROVIDER:
			return "Claude Code";
		case ANTIGRAVITY_PROVIDER:
			return "Antigravity";
		case CUSTOM_PROVIDER.id:
			return CUSTOM_PROVIDER.label;
		default:
			return (NATIVE_SUBSCRIPTIONS.find((p) => p.logicalId === base) ?? AUTH_PROVIDER_KEYS.find((p) => p.id === base))?.label ?? base;
	}
}

/** Label and account badge per connected catalog provider. A badge shows on a customized
 *  account, and on every account of a provider that has more than one. */
export function buildProviderMeta(rows: readonly CatalogProvider[]): Record<string, CatalogProviderDisplayMeta> {
	const customized = new Map<string, ProviderAccount>();
	for (const account of modelPickerConfigStore.read().accounts) {
		customized.set(providerIdForAccount(account), account);
		if (account.provider === CHATGPT_PROVIDER && account.settings.registrationId) {
			customized.set(formatAccountProvider(CHATGPT_PROVIDER, account.settings.registrationId), account);
		}
	}
	const emails = new Map(chatGPTConnectedAccounts().map((a) => [a.id, a.email]));
	const byBase = Map.groupBy(rows.filter((row) => row.keyPresent), (row) => baseProviderOf(row.id));
	return Object.fromEntries(
		[...byBase].flatMap(([base, siblings]) =>
			siblings.map((row, index): [string, CatalogProviderDisplayMeta] => {
				const { accountId } = parseAccountProvider(row.id);
				const custom = customized.get(row.id);
				const email = base === CHATGPT_PROVIDER && accountId ? emails.get(accountId) : undefined;
				const label = custom?.name ?? email ?? defaultProviderLabel(base);
				const auto = defaultBadgeFor(row.id === base ? "Default" : label, index);
				const badge = custom
					? { badge: badgeLetterFromName(custom.name, index), badgeColor: custom.accentColor }
					: siblings.length > 1 && { badge: auto.badge, badgeColor: auto.color };
				return [row.id, { baseProvider: base, label, ...badge, ...(accountId ? { accountId } : {}) }];
			}),
		),
	);
}

function dirExistsOnDisk(dir: string): boolean {
	try {
		return fs.statSync(/* turbopackIgnore: true */ resolveAccountPath(dir)).isDirectory();
	} catch {
		return false;
	}
}

function accountStatus(account: ProviderAccount, index: number): ProviderAccountStatus {
	const isDefault = account.id === DEFAULT_ACCOUNT_ID;
	const base = { providerId: providerIdForAccount(account), badge: badgeLetterFromName(account.name, index), isDefault };
	switch (account.provider) {
		case CLAUDE_CODE_PROVIDER: {
			const { configDir } = account.settings;
			return { ...account, ...base, ...(configDir ? { dirExists: dirExistsOnDisk(configDir) } : {}) };
		}
		case ANTIGRAVITY_PROVIDER: {
			if (isDefault) return { ...account, ...base };
			const { message, signingIn } = checkStateOf(account.id);
			return {
				...account,
				...base,
				installed: antigravityInstalled(),
				models: account.settings.models?.length ?? 0,
				...(message ? { problem: message } : {}),
				...(signingIn ? { signingIn } : {}),
			};
		}
		case CHATGPT_PROVIDER:
			return { ...account, ...base };
		default:
			return assertNever(account);
	}
}

export function modelPickerSnapshot(): ModelPickerApiResponse {
	const config = modelPickerConfigStore.read();
	return { config, accounts: config.accounts.map(accountStatus), antigravityAvailable: antigravitySwitchOn() };
}

function recordFailedCheck(accountId: string, problem: string): void {
	checkStateOf(accountId).message = problem;
	try {
		patchAntigravitySettings(accountId, ({ checkedAt: _stale, ...settings }) => settings);
	} catch {
		console.error("Antigravity account: could not record failed check.");
	}
}

/** An added Antigravity account that can be probed now, or why not. */
type ProbeTarget = { kind: "ready"; folder: string } | { kind: "unknown" } | { kind: "disabled" } | { kind: "not-installed" };
function probeTarget(accountId: string): ProbeTarget {
	const account = antigravitySwitchOn() && accountId !== DEFAULT_ACCOUNT_ID ? findAccount(ANTIGRAVITY_PROVIDER, accountId) : undefined;
	if (!account?.settings.appDataDir) return { kind: "unknown" };
	if (!account.enabled) return { kind: "disabled" };
	if (!antigravityInstalled()) return { kind: "not-installed" };
	return { kind: "ready", folder: resolveAccountPath(account.settings.appDataDir) };
}

/** List the account's models through its agent. A newer check or sign-in supersedes this one. */
async function checkAntigravityAccount(accountId: string): Promise<void> {
	const target = probeTarget(accountId);
	if (target.kind === "unknown") return;
	const state = checkStateOf(accountId);
	const generation = ++state.generation;
	if (target.kind === "disabled") {
		state.message = undefined;
		return;
	}
	if (target.kind === "not-installed") return recordFailedCheck(accountId, AntigravityMessage.NotInstalled);
	initAuthEnv();
	try {
		const { models, agentVersion } = await checkAntigravityAgent(antigravityRuntimeForAccount(accountId, target.folder));
		if (state.generation !== generation) return;
		patchAntigravitySettings(accountId, ({ agentVersion: _previous, ...settings }) => ({
			...settings,
			models: mergeModels(settings.models ?? [], models),
			...(agentVersion ? { agentVersion } : {}),
			checkedAt: new Date().toISOString(),
		}));
		state.message = undefined;
	} catch (error) {
		if (state.generation === generation) recordFailedCheck(accountId, describeAgentError(error));
	}
}

async function signInAntigravityAccount(accountId: string): Promise<void> {
	const target = probeTarget(accountId);
	if (target.kind === "unknown" || target.kind === "disabled") return;
	const state = checkStateOf(accountId);
	if (state.signingIn) return;
	if (target.kind === "not-installed") return recordFailedCheck(accountId, AntigravityMessage.NotInstalled);
	state.signingIn = true;
	const generation = ++state.generation;
	const superseded = () => state.generation !== generation || !findAccount(ANTIGRAVITY_PROVIDER, accountId)?.enabled;
	try {
		initAuthEnv();
		await antigravityRuntimeForAccount(accountId, target.folder).signIn();
		if (!superseded()) await checkAntigravityAccount(accountId);
	} catch (error) {
		if (!superseded()) recordFailedCheck(accountId, describeAgentError(error));
	} finally {
		state.signingIn = false;
	}
}

class Refusal extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

type Body = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function requiredId(body: Body): string {
	const id = text(body.id);
	if (!id) throw new Refusal(400, "Account id is required.");
	return id;
}

function accountRef(body: Body): { provider: AccountProviderKind; id: string } {
	const id = text(body.id);
	if (!isAccountProviderKind(body.provider) || !id) throw new Refusal(400, "Provider and account id are required.");
	return { provider: body.provider, id };
}

const makeProfileDir = (dir: string) => fs.mkdirSync(/* turbopackIgnore: true */ resolveAccountPath(dir), { recursive: true, mode: 0o700 });

/** A new account's record; a CLI account without a named folder gets a managed one. */
function newAccount(provider: AccountProviderKind, identity: Omit<ProviderAccount, "provider" | "settings">, raw: Body): ProviderAccount {
	const { id } = identity;
	const isDefault = id === DEFAULT_ACCOUNT_ID;
	switch (provider) {
		case CLAUDE_CODE_PROVIDER: {
			if (isDefault) return { ...identity, provider, settings: {} };
			const named = text(raw.configDir);
			const configDir = named || managedClaudeCodeDir(id);
			if (!named) makeProfileDir(configDir);
			return { ...identity, provider, settings: { configDir } };
		}
		case ANTIGRAVITY_PROVIDER: {
			if (isDefault) return { ...identity, provider, settings: {} };
			const appDataDir = text(raw.appDataDir) || managedAntigravityDir(id);
			makeProfileDir(appDataDir);
			return { ...identity, provider, settings: { appDataDir, models: [] } };
		}
		case CHATGPT_PROVIDER: {
			const registrationId = text(raw.registrationId) || (isDefault ? "" : id);
			return { ...identity, provider, settings: registrationId ? { registrationId } : {} };
		}
		default:
			return assertNever(provider);
	}
}

function addAccount(body: Body): void {
	const { provider } = body;
	if (!isAccountProviderKind(provider)) throw new Refusal(400, "Invalid provider kind.");
	if (provider === ANTIGRAVITY_PROVIDER && !antigravitySwitchOn()) throw new Refusal(404, "Antigravity is unavailable.");
	const name = text(body.name);
	if (!name) throw new Refusal(400, "Account name is required.");
	const { accounts } = modelPickerConfigStore.read();
	const id = text(body.id) || slugifyAccountId(name, accounts.filter((a) => a.provider === provider).map((a) => a.id));
	const accentColor = isBadgeColor(body.accentColor) ? body.accentColor : defaultBadgeFor(name, accounts.length + 1).color;
	const account = newAccount(provider, { id, name, accentColor, enabled: true }, recordOr(body.settings));
	modelPickerConfigStore.update((c) => ({ accounts: [...c.accounts.filter((a) => a.provider !== provider || a.id !== id), account] }));
}

function editedAccount(account: ProviderAccount, body: Body): ProviderAccount {
	const identity = {
		name: text(body.name) || account.name,
		accentColor: isBadgeColor(body.accentColor) ? body.accentColor : account.accentColor,
		enabled: typeof body.enabled === "boolean" ? body.enabled : account.enabled,
	};
	const raw = recordOr(body.settings);
	switch (account.provider) {
		case CLAUDE_CODE_PROVIDER: {
			const configDir = text(raw.configDir);
			return { ...account, ...identity, settings: { ...account.settings, ...(configDir ? { configDir } : {}) } };
		}
		case ANTIGRAVITY_PROVIDER: {
			const appDataDir = text(raw.appDataDir);
			return { ...account, ...identity, settings: { ...account.settings, ...(appDataDir ? { appDataDir } : {}) } };
		}
		case CHATGPT_PROVIDER:
			return { ...account, ...identity };
		default:
			return assertNever(account);
	}
}

/** Edit an account; the first edit of a default or ChatGPT account creates its record. */
function updateAccount(body: Body): void {
	const { provider, id } = accountRef(body);
	if (!findAccount(provider, id)) {
		const name = text(body.name);
		if (!name) throw new Refusal(404, "Account not found.");
		modelPickerConfigStore.update(({ accounts }) => {
			const identity = { id, name, accentColor: defaultBadgeFor(name, accounts.length).color, enabled: true };
			const created: ProviderAccount =
				provider === CHATGPT_PROVIDER
					? { ...identity, provider, settings: id === DEFAULT_ACCOUNT_ID ? {} : { registrationId: id } }
					: { ...identity, provider, settings: {} } satisfies CliAccount;
			return { accounts: [...accounts, editedAccount(created, { ...body, settings: undefined })] };
		});
		return;
	}
	if (provider === ANTIGRAVITY_PROVIDER && id !== DEFAULT_ACCOUNT_ID && body.enabled === false) stopAntigravityAccountRuntime(id);
	modelPickerConfigStore.update((c) => ({
		accounts: c.accounts.map((a) => (a.provider === provider && a.id === id ? editedAccount(a, body) : a)),
	}));
}

function deleteAccount(body: Body): void {
	const { provider, id } = accountRef(body);
	const isDefault = id === DEFAULT_ACCOUNT_ID;
	if (provider === ANTIGRAVITY_PROVIDER && !isDefault) {
		stopAntigravityAccountRuntime(id);
		checkStates().delete(id);
	}
	modelPickerConfigStore.update((c) => {
		const accounts = c.accounts.filter((a) => a.provider !== provider || a.id !== id);
		if (isDefault) return { accounts };
		const providerId = formatAccountProvider(provider, id);
		const { [providerId]: _hidden, ...hiddenModels } = c.hiddenModels;
		const { [providerId]: _order, ...modelOrder } = c.modelOrder;
		return { accounts, hiddenModels, modelOrder, favorites: c.favorites.filter((f) => f.provider !== providerId) };
	});
}

const ACTIONS = new Map<unknown, (body: Body) => void | Promise<void>>([
	["addAccount", addAccount],
	["updateAccount", updateAccount],
	["deleteAccount", deleteAccount],
	["checkAntigravityAccount", (body) => checkAntigravityAccount(requiredId(body))],
	["signInAntigravityAccount", (body) => signInAntigravityAccount(requiredId(body))],
]);

function savePreferences(body: Body): void {
	modelPickerConfigStore.update((): Partial<ModelPickerConfig> => ({
		...(Object.hasOwn(body, "favorites") ? { favorites: sanitizeFavorites(body.favorites) } : {}),
		...(Object.hasOwn(body, "hiddenModels") ? { hiddenModels: sanitizeStringListMap(body.hiddenModels) } : {}),
		...(Object.hasOwn(body, "modelOrder") ? { modelOrder: sanitizeStringListMap(body.modelOrder) } : {}),
	}));
}

function crossOrigin(request: Request): boolean {
	const origin = subscriptionRequestOrigin(request);
	const supplied = request.headers.get("origin");
	return request.headers.get("sec-fetch-site") === "cross-site" || (supplied !== null && Boolean(origin) && supplied !== origin);
}

/** Apply one request; the status to answer with. */
async function applyRequest(request: Request): Promise<number> {
	if (request.method === "GET") return 200;
	if (crossOrigin(request)) throw new Refusal(403, "Model picker settings require a same-origin request.");
	const body: unknown = await request.json().catch(() => null);
	if (!isRecord(body)) throw new Refusal(400, "Expected a JSON object body.");
	if (request.method === "PUT") {
		savePreferences(body);
		return 200;
	}
	if (request.method !== "POST") throw new Refusal(405, "Method not allowed");
	const action = ACTIONS.get(body.action);
	if (!action) throw new Refusal(400, `Unknown action "${typeof body.action === "string" ? body.action : ""}".`);
	await action(body);
	return body.action === "addAccount" ? 201 : 200;
}

export async function modelPickerResponse(request: Request): Promise<Response> {
	const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
	try {
		const status = await applyRequest(request);
		return Response.json(modelPickerSnapshot(), { status, headers });
	} catch (error) {
		if (!(error instanceof Refusal)) throw error;
		return Response.json({ error: error.message }, { status: error.status, headers });
	}
}

// Keep Pi's providers in step with the saved accounts once this server module loads.
configureAccountProviderSync(syncAccountProviders);
