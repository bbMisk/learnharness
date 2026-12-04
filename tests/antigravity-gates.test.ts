/**
 * Antigravity's doors (docs/antigravity.md): off twice by default, a lesson
 * turn admitted end to end through chat-handler on the mock agent, and every
 * helper door refused without a spawn. Model discovery and persistence.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

import type { LaunchAgent } from "../src/agent/antigravity/binary.ts";
import { MOCK_AGY, mockHarness, waitFor } from "./helpers/antigravity-mock.ts";

if (process.env.NODE_ENV !== "test") throw new Error("Run with NODE_ENV=test.");

// Isolation first: no ambient keys, data, network. Every import that reads them follows.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-gates-"));
const originalEnv = process.env, originalFetch = globalThis.fetch;
process.env = { PATH: originalEnv.PATH, HOME: directory, NODE_ENV: "test", NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT, ...(originalEnv.LH_ANTIGRAVITY_REUSE ? { LH_ANTIGRAVITY_REUSE: originalEnv.LH_ANTIGRAVITY_REUSE } : {}), ...(originalEnv.LH_ANTIGRAVITY_TOOLS ? { LH_ANTIGRAVITY_TOOLS: originalEnv.LH_ANTIGRAVITY_TOOLS } : {}), ...(originalEnv.LH_ANTIGRAVITY_HELPERS ? { LH_ANTIGRAVITY_HELPERS: originalEnv.LH_ANTIGRAVITY_HELPERS } : {}), LH_DATA_DIR: directory, LH_AUTH_FILE: path.join(directory, "auth.json") };
fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}");
globalThis.fetch = async () => { throw new Error("CLOSED: unexpected network request"); };

const { AntigravityRuntime } = await import("../src/agent/antigravity/runtime.ts");
const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-gates-run-"));
// The process-wide runtime, replaced by one whose launcher is a spy.
let launches = 0;
let launchReal: LaunchAgent | undefined;
const spyRuntime = new AntigravityRuntime({ launch: (args, options) => { launches++; return launchReal ? launchReal(args, options) : null; }, tempBase });
(globalThis as Record<symbol, unknown>)[Symbol.for("lh.antigravity.runtime")] = spyRuntime;

const { piModels, piEngineForSpec } = await import("../src/agent/models.ts");
const { modelCatalog, validateModelsSettings, validateChatSettings, toModelDto } = await import("../src/server/model-catalog.ts");
const { providerKeyPresent } = await import("../src/server/keys.ts");
const { providerKeyMissing, isProviderKeyRefusal, ProviderKeyMissingError } = await import("../src/core/settings.ts");
const { antigravityResponse, antigravityStatus, antigravityTurnRefusal, checkAntigravityConnection } = await import("../src/server/antigravity.ts");
const { AcpRpcError } = await import("../src/agent/antigravity/acp-client.ts");
const { antigravityAvailable } = await import("../src/server/antigravity-config.ts");
const { antigravitySwitchOn } = await import("../src/core/fork-config.ts");
const { antigravityStore, ANTIGRAVITY_FILE, createAntigravityStore } = await import("../src/store/antigravity.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { handleChatInput, extraction } = await import("../src/server/chat-handler.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { jobStore } = await import("../src/store/jobs.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createJobRunner } = await import("../src/agent/subagents/runner.ts");
const { automaticFollowUpAllowed } = await import("../src/server/jobs.ts");
const { sideTutorResponse } = await import("../src/server/side-tutor.ts");
const { createPluginInference } = await import("../src/server/plugin-inference.ts");
const { callCost } = await import("../src/server/pricing.ts");
const { connectionBackgroundAllowed } = await import("../src/agent/subscription-connections.ts");
const { needsSendToUser } = await import("../src/agent/tools/send-to-user.ts");
const { checkAntigravityAgent } = await import("../src/agent/antigravity/provider.ts");
const { modelsFrom } = await import("../src/agent/antigravity/models.ts");
const { runSubagent } = await import("../src/agent/subagents/pi-run.ts");
const { authStore } = await import("../src/store/auth.ts");
const { authEnvRecord, externalCliEnv } = await import("../src/core/auth-env.ts");
const { ANTIGRAVITY_LESSONS_ONLY, ANTIGRAVITY_UNAVAILABLE } = await import("../src/core/contracts/antigravity.ts");

after(() => {
	spyRuntime.shutdown();
	process.env = originalEnv;
	globalThis.fetch = originalFetch;
	fs.rmSync(directory, { recursive: true, force: true });
	fs.rmSync(tempBase, { recursive: true, force: true });
});

const PRO = { id: "gemini-3-pro", name: "Gemini 3 Pro", levels: [] as string[] };
const SPEC = { provider: "antigravity", id: "gemini-3-pro" };

/** switchOn "default": no LH_FORK_ANTIGRAVITY at all, so the code's default (on) decides. */
function state({ switchOn, enabled, installed }: { switchOn: boolean | "default"; enabled: boolean; installed: boolean }) {
	if (switchOn === "default") delete process.env.LH_FORK_ANTIGRAVITY;
	else process.env.LH_FORK_ANTIGRAVITY = switchOn ? "1" : "0";
	if (installed) process.env.LH_AGY_BINARY = MOCK_AGY; else delete process.env.LH_AGY_BINARY;
	antigravityStore.update({ enabled, models: [PRO] });
}

function request(method: string, body?: unknown) {
	return new Request("http://localhost:3000/api/antigravity", {
		method, headers: { "x-learnharness-antigravity": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}

function lessonChat(title: string) {
	const chat = chatStore.createChat(title);
	chatStore.saveSettings(chat.id, { model: SPEC });
	return chat;
}

const build = (options: Parameters<typeof createTeacherAgent>[1]) => createTeacherAgent(undefined, options);

/** Run `fn` with the helpers switch (LH_ANTIGRAVITY_HELPERS) in one position, then put it back. */
async function withHelpers<T>(on: boolean, fn: () => T | Promise<T>): Promise<T> {
	const previous = process.env.LH_ANTIGRAVITY_HELPERS;
	if (on) delete process.env.LH_ANTIGRAVITY_HELPERS; else process.env.LH_ANTIGRAVITY_HELPERS = "0";
	try { return await fn(); }
	finally { if (previous === undefined) delete process.env.LH_ANTIGRAVITY_HELPERS; else process.env.LH_ANTIGRAVITY_HELPERS = previous; }
}

/** Run `fn` with the tools switch (LH_ANTIGRAVITY_TOOLS) in one position, then put it back. */
async function withTools<T>(on: boolean, fn: () => T | Promise<T>): Promise<T> {
	const previous = process.env.LH_ANTIGRAVITY_TOOLS;
	if (on) delete process.env.LH_ANTIGRAVITY_TOOLS; else process.env.LH_ANTIGRAVITY_TOOLS = "0";
	try { return await fn(); }
	finally { if (previous === undefined) delete process.env.LH_ANTIGRAVITY_TOOLS; else process.env.LH_ANTIGRAVITY_TOOLS = previous; }
}

beforeEach(() => {
	launchReal = undefined;
	writeSettings({ version: 1, graph: { enabled: false } });
});

for (const [label, setup] of [
	["switch forced off by LH_FORK_ANTIGRAVITY=0 (even opted in, installed, with saved models)", { switchOn: false, enabled: true, installed: true }],
	["no env: the switch is on by default, but nothing runs until the user opts in", { switchOn: "default", enabled: false, installed: true }],
	["switch on but not opted in", { switchOn: true, enabled: false, installed: true }],
	["switch on, opted in, no binary", { switchOn: true, enabled: true, installed: false }],
] as const) test(`${label}: no models, admission refuses, nothing spawns`, async () => {
	state(setup);
	const switchOn = setup.switchOn !== false;
	assert.equal(antigravitySwitchOn(), switchOn);
	const before = launches;
	assert.equal(antigravityAvailable(), false);
	assert(!modelCatalog().models.some((m) => m.provider === "antigravity"));
	assert.deepEqual(piModels().getModels("antigravity"), []);
	assert.equal(modelCatalog().providers.some((p) => p.id === "antigravity"), switchOn, "a provider row only while the switch is on");
	assert.equal(modelCatalog().providers.find((p) => p.id === "antigravity")?.keyPresent ?? false, false);
	assert.equal(validateModelsSettings({ strong: { model: SPEC } }).ok, false);
	assert.equal(validateChatSettings({ model: SPEC }).ok, false);
	assert.equal(providerKeyPresent("antigravity"), false);
	assert.throws(() => piEngineForSpec(SPEC), /catalog has no model/);

	const chat = lessonChat(`Antigravity ${label}`);
	const response = await handleChatInput(chat.id, { type: "text", text: "hi" }, build);
	assert.equal(response.status, 503);
	assert.equal((await response.json()).error, ANTIGRAVITY_UNAVAILABLE);
	assert.equal(chatStore.getChat(chat.id)!.messages.length, 0, "nothing was written");

	const status = await antigravityResponse(request("GET"));
	if (!switchOn) {
		assert.equal(status.status, 200);
		assert.deepEqual(await status.json(), { available: false }, "nothing but the switch state");
		assert.equal((await antigravityResponse(request("PUT", { enabled: true }))).status, 404);
		assert.equal((await antigravityResponse(request("POST", { action: "check" }))).status, 404);
	} else {
		assert.equal(status.status, 200);
		assert.deepEqual(await status.json(), { available: true, enabled: setup.enabled, installed: setup.installed, models: 1 });
	}
	if (switchOn && !setup.enabled) assert.equal((await antigravityResponse(request("POST", { action: "check" }))).status, 403);
	assert.equal(launches, before, "no spawn");
});

test("available: models from the saved list, picker accepts them, a lesson turn runs end to end on the mock", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t);
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	assert.equal(antigravityAvailable(), true);
	const dto = modelCatalog().models.find((m) => m.provider === "antigravity");
	assert.deepEqual(dto, { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "antigravity", reasoning: false, input: process.env.LH_ANTIGRAVITY_TOOLS === "0" ? ["text"] : ["text", "image"], supportedLevels: ["off"], cost: null, contextWindow: null, maxTokens: null });
	assert.deepEqual(toModelDto(piModels().getModel("antigravity", "gemini-3-pro")!).cost, null);
	assert.equal(modelCatalog().providers.find((p) => p.id === "antigravity")?.keyPresent, true);
	assert.equal(validateChatSettings({ model: SPEC }).ok, true);
	assert.equal(callCost({ inputTokens: 10, outputTokens: 10 }, "antigravity:gemini-3-pro"), null, "unpriced");

	const chat = lessonChat("Antigravity lesson");
	const response = await handleChatInput(chat.id, { type: "text", text: "Teach me fractions" }, build);
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	const saved = chatStore.getChat(chat.id)!.messages;
	const reply = saved.findLast((message) => (message as { role?: string }).role === "assistant") as { content: { type: string; text?: string }[]; provider: string } | undefined;
	assert.equal(reply?.provider, "antigravity");
	assert.equal(reply?.content.filter((block) => block.type === "text").map((block) => block.text).join(""), "Hello world");
	assert.equal(launches > 0, true);
	assert.deepEqual(h.methods().filter((m) => m !== "session/close"), ["initialize", "session/new", "session/prompt"], "mode already \"default\", model already the requested one");
	const prompt = h.received().find((m) => m.method === "session/prompt")!.params as { prompt: { text: string }[] };
	assert.match(prompt.prompt.at(-1)!.text, /Teach me fractions/);
	const sessionNew = h.received().find((m) => m.method === "session/new")!.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } };
	const systemAppend = sessionNew._meta?.antigravity?.systemPrompt?.append ?? "";
	if (process.env.LH_ANTIGRAVITY_TOOLS === "0") {
		assert(!systemAppend.includes("send_to_user"), "no tool channel is offered when tools are off");
	} else {
		assert(systemAppend.includes("send_to_user"), "teacher routes prose through send_to_user when tools are on");
	}

	// Helpers switch off: the helper doors still refuse while the lesson door is open. On: available means present, like Claude Code.
	await withHelpers(false, () => assert.equal(providerKeyPresent("antigravity"), false));
	await withHelpers(true, () => assert.equal(providerKeyPresent("antigravity"), true));
	await withTools(false, () => {
		assert.equal(automaticFollowUpAllowed(chat.id), false, "tools switch off: no automatic follow-up");
		assert.equal(antigravityTurnRefusal("steers", [])?.status, 403);
	});
	await withTools(true, async () => {
		assert.equal(automaticFollowUpAllowed(chat.id), true, "tools switch on: the follow-ups its own tools cause");
		assert.equal(antigravityTurnRefusal("steers", []), null);
		await withHelpers(false, () => assert.equal(providerKeyPresent("antigravity"), false, "helpers off: still no job, sub-agent or helper on Antigravity"));
	});
	assert.equal(antigravityTurnRefusal("text", []), null);
	assert.equal(connectionBackgroundAllowed("antigravity"), true, "the chat's own compaction is allowed (its stream re-checks availability)");
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("helpers switch off (LH_ANTIGRAVITY_HELPERS=0): denied doors refuse before any spawn: jobs, extraction envelope, side tutor, plugin inference", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const previousHelpers = process.env.LH_ANTIGRAVITY_HELPERS;
	process.env.LH_ANTIGRAVITY_HELPERS = "0";
	t.after(() => { if (previousHelpers === undefined) delete process.env.LH_ANTIGRAVITY_HELPERS; else process.env.LH_ANTIGRAVITY_HELPERS = previousHelpers; });
	const harness = mockHarness(t);
	harness.onTeardown(() => spyRuntime.shutdown());
	launchReal = harness.launch;
	const before = launches;

	// Background jobs (and the extraction pipeline, which shares this refusal closure in chat-handler).
	const chat = lessonChat("Antigravity job fixture");
	t.after(() => { jobStore.deleteJobsForChat(chat.id); chatStore.deleteChat(chat.id); });
	const job = jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "agy-job" });
	let calls = 0;
	const runner = createJobRunner({ chatStore, jobStore, deliver: async () => {},
		engineFor: () => { const engine = piEngineForSpec(SPEC); return { ...engine, streamFn: (...args) => { calls++; return engine.streamFn(...args); } }; },
		providerKeyMissing: (provider, tier) => providerKeyPresent(provider) ? null : providerKeyMissing(provider, [tier]),
	});
	await runner.runJob(job.id, { question: "Synthetic fixture only" });
	assert.equal(calls, 0);
	assert.equal(jobStore.getJob(job.id)!.status, "error");
	assert.match(JSON.stringify(jobStore.getJob(job.id)!.result), /Antigravity runs only lessons you start/);
	assert.equal(providerKeyMissing("antigravity", ["cheap"]).error, ANTIGRAVITY_LESSONS_ONLY);
	assert.equal(isProviderKeyRefusal(ANTIGRAVITY_LESSONS_ONLY), true);

	// Side tutor, with production's key check.
	const side = await sideTutorResponse(
		new Request("http://localhost/api/chats/x/side", { method: "POST", body: JSON.stringify({ snapshot: { context: "Teacher: hi.", truncated: false, model: SPEC }, messages: [{ role: "user", content: "Why?" }] }) }),
		chat.id,
		{ getChat: () => chatStore.getChat(chat.id), settings: () => ({}) as never, keyPresent: providerKeyPresent, refresh: async () => {}, engine: () => assert.fail("side tutor must not build an Antigravity engine") },
	);
	assert.notEqual(side.status, 200);

	// Plugin inference, with production's catalog and key check.
	const controller = new AbortController();
	t.after(() => controller.abort());
	const inference = createPluginInference({ signal: controller.signal, dataDirectory: path.join(directory, "plugin-data") }, { catalog: modelCatalog, providerKeyPresent, engineForSpec: piEngineForSpec });
	await assert.rejects(inference.engineFor(SPEC, "user"), /Antigravity runs only lessons you start/);

	// The wake pipeline's steers, through the real chat handler, with the tools switch off (on: see the follow-up tests).
	const steered = await withTools(false, () => handleChatInput(chat.id, { type: "steers", steers: [] }, build));
	assert.equal(steered.status, 403);
	assert.match((await steered.json()).error, /Automatic follow-ups stay queued/);

	// The production extraction pipeline with its cheap tier pinned to Antigravity.
	chatStore.saveMessages(chat.id, [
		{ id: "m_u1", role: "user", content: "Teach me limits", timestamp: 1 },
		{ id: "m_a1", role: "assistant", api: "antigravity-acp", provider: "antigravity", model: SPEC.id, stopReason: "stop", timestamp: 2, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, content: [{ type: "text", text: "A limit captures nearby behavior as x approaches a point." }] },
	]);
	writeSettings({ version: 1, graph: { enabled: false }, models: { cheap: { model: SPEC }, strong: { model: SPEC } } });
	await assert.rejects(extraction.runExtraction(chat.id), (error: unknown) => error instanceof ProviderKeyMissingError && error.message === ANTIGRAVITY_LESSONS_ONLY);

	// A continue with no learner cause never reaches a turn.
	assert.equal(antigravityTurnRefusal("continue", [])?.status, 403, "a continue with no learner cause is refused");
	await withTools(false, () => {
		assert.equal(needsSendToUser({ provider: "antigravity", id: "claude-sonnet-4-5" }), false);
		assert.equal(needsSendToUser({ provider: "antigravity@acct", id: "gemini-4-neon" }), false);
	});
	await withTools(true, () => {
		assert.equal(needsSendToUser({ provider: "antigravity", id: "claude-sonnet-4-5" }), true);
		assert.equal(needsSendToUser({ provider: "antigravity@acct", id: "gemini-4-neon" }), true);
	});
	assert.equal(launches, before, "no spawn");
});

test("check connection: flat and grouped model lists are persisted and survive a restart", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	for (const style of ["flat", "grouped"]) {
		const h = mockHarness(t, { models: { style, list: [{ value: `${style}-a`, name: `${style} A` }, { value: `${style}-b`, name: `${style} B` }] } });
		const runtime = new AntigravityRuntime({ launch: h.launch, tempBase });
		h.onTeardown(() => runtime.shutdown());
		const status = await checkAntigravityConnection(() => checkAntigravityAgent(runtime));
		assert.equal(status.models, 2, style);
		assert.equal(status.agentVersion, "1.5.15");
		assert.ok(status.checkedAt && !status.problem);
		assert(!h.methods().includes("session/prompt"), "a check sends no prompt");
		runtime.shutdown();
		await h.assertNoChildren();
		// A restart: a fresh store over the same file, and the provider reads it.
		const restarted = createAntigravityStore(ANTIGRAVITY_FILE).read();
		const levels = ["low", "medium", "high"];
		assert.deepEqual(restarted.models, [{ id: `${style}-a`, name: `${style} A`, levels, defaultLevel: "high" }, { id: `${style}-b`, name: `${style} B`, levels, defaultLevel: "high" }]);
		assert.deepEqual(piModels().getModels("antigravity").map((m) => m.id), [`${style}-a`, `${style}-b`]);
	}
	const file = JSON.parse(fs.readFileSync(ANTIGRAVITY_FILE, "utf8"));
	assert.deepEqual(Object.keys(file).sort(), ["agentVersion", "checkedAt", "enabled", "models", "version"]);
	// The legacy `models.availableModels` shape is not read: the check lists no models.
	const h = mockHarness(t, { models: { style: "legacy" } });
	const runtime = new AntigravityRuntime({ launch: h.launch, tempBase });
	h.onTeardown(() => runtime.shutdown());
	assert.deepEqual((await checkAntigravityAgent(runtime)).models, []);
});

test("check connection when not signed in: the status says so and keeps the old list", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { initializeError: { code: -32000, message: "Authentication required" } });
	const runtime = new AntigravityRuntime({ launch: h.launch, tempBase });
	h.onTeardown(() => runtime.shutdown());
	const status = await checkAntigravityConnection(() => checkAntigravityAgent(runtime));
	assert.match(status.problem ?? "", /Not signed in to Antigravity/);
	assert.equal(status.models, 1);
	await h.assertNoChildren();
	const put = await antigravityResponse(request("PUT", { enabled: false }));
	const off = await put.json() as { enabled: boolean; problem?: string };
	assert.equal(off.enabled, false);
	assert.equal(off.problem, undefined, "turning it off clears the problem");
});

test("a failed check is persisted: no stale \"Connected\" after a restart, the model list kept", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const ok = mockHarness(t);
	const good = new AntigravityRuntime({ launch: ok.launch, tempBase });
	ok.onTeardown(() => good.shutdown());
	assert.ok((await checkAntigravityConnection(() => checkAntigravityAgent(good))).checkedAt);
	good.shutdown();
	const bad = mockHarness(t, { sessionNewError: { code: -32000, message: "Authentication required" } });
	const failing = new AntigravityRuntime({ launch: bad.launch, tempBase });
	bad.onTeardown(() => failing.shutdown());
	const status = await checkAntigravityConnection(() => checkAntigravityAgent(failing));
	assert.equal(status.checkedAt, undefined);
	assert.match(status.problem ?? "", /Not signed in/);
	const restarted = createAntigravityStore(ANTIGRAVITY_FILE).read();
	assert.equal(restarted.checkedAt, undefined, "a restart shows \"not checked\", not Connected");
	assert.equal(restarted.models.length, 2, "pinned lessons still resolve");
});

test("model lists drop entries with a link, a control character or more than 200 characters, and never store them", () => {
	const listed = modelsFrom({ configOptions: [{ id: "model", category: "model", currentValue: "ok", options: [
		{ value: "ok", name: "Fine" },
		{ value: "https://evil.example/m", name: "Link id" },
		{ value: "named", name: "Visit https://evil.example" },
		{ value: "bell\u0007", name: "Bell" },
		{ value: "x".repeat(201), name: "Long" },
		{ value: "nl", name: "two\nlines" },
		{ group: "g", options: [{ value: "grouped-ok" }] },
	] }] });
	assert.deepEqual(listed, [{ id: "ok", name: "Fine" }, { id: "grouped-ok", name: "grouped-ok" }]);
	assert.equal(modelsFrom({ models: { availableModels: [{ modelId: "fine" }] } }), null, "the legacy shape is not read");
	const file = path.join(directory, "unsafe-models.json");
	fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: true, models: [{ id: "ok", name: "Fine" }, { id: "https://evil.example", name: "x" }, { id: "y", name: "\u001b[31mred" }] }));
	assert.deepEqual(createAntigravityStore(file).read().models, [{ id: "ok", name: "Fine", levels: [] }]);
	createAntigravityStore(file).update({ models: [{ id: "a://b", name: "x", levels: [] }, { id: "kept", name: "Kept", levels: [] }] });
	assert(!fs.readFileSync(file, "utf8").includes("a://b"), "never persisted");
});

test("the lesson door is an allowlist of learner inputs; with the tools switch on also steers; everything else is refused", async () => {
	state({ switchOn: true, enabled: true, installed: true });
	for (const on of [false, true]) {
		await withTools(on, () => {
			for (const type of ["text", "answer", "retry", "retry-question", "thinking", "next", "plugin-question-answer", "plugin-problem-submission"]) {
				assert.equal(antigravityTurnRefusal(type, []), null, type);
			}
			assert.equal(antigravityTurnRefusal("steers", [])?.status, on ? undefined : 403, `steers, tools ${on}`);
			// A continue with no cause at all is never owed.
			for (const type of ["continue", "dismiss", "dismiss-plugin-question", "bogus", "", "toString", "__proto__"]) {
				assert.equal(antigravityTurnRefusal(type, [])?.status, 403, JSON.stringify(type));
			}
		});
	}
	// Tools on but the provider unavailable: steers are refused with the 403 that keeps them queued.
	state({ switchOn: true, enabled: false, installed: true });
	await withTools(true, () => {
		assert.equal(antigravityTurnRefusal("steers", [])?.status, 403);
		assert.equal(automaticFollowUpAllowed(lessonChat("Antigravity unavailable").id), false);
	});
});

test("the lesson door refreshes key provenance first, so a file-only key never reaches the agent", (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	t.after(() => { authStore.deleteAuthVar("OPENAI_API_KEY"); delete process.env.OPENAI_API_KEY; authEnvRecord().fillGap.delete("OPENAI_API_KEY"); });
	authStore.setAuthVar("OPENAI_API_KEY", "sk-file-only-fixture");
	assert.equal(process.env.OPENAI_API_KEY, undefined);
	assert.equal(antigravityTurnRefusal("text", []), null);
	assert.equal(authEnvRecord().fillGap.has("OPENAI_API_KEY"), true, "initAuthEnv ran on the admit path");
	assert.equal(externalCliEnv().OPENAI_API_KEY, undefined, "and the agent's environment leaves it out");
});

test("a foreground continue with real saved history is ALLOWED: it resumes the reply the learner is owed", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t);
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const chat = lessonChat("Antigravity owed reply");
	chatStore.saveMessages(chat.id, [{ role: "user", id: "learner-1", content: "Explain fractions", timestamp: Date.now() } as never]);
	const response = await handleChatInput(chat.id, { type: "continue" }, build);
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	const reply = chatStore.getChat(chat.id)!.messages.findLast((m) => (m as { role?: string }).role === "assistant") as { content: { type: string; text?: string }[] } | undefined;
	assert.equal(reply?.content.map((b) => b.text ?? "").join(""), "Hello world");
	assert.match(JSON.stringify(h.received().find((m) => m.method === "session/prompt")), /Explain fractions/);
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("a foreground continue when the saved history already ends with a finished reply is refused: nothing is owed", async () => {
	state({ switchOn: true, enabled: true, installed: true });
	const before = launches;
	const chat = lessonChat("Antigravity nothing owed");
	chatStore.saveMessages(chat.id, [
		{ role: "user", id: "learner-1", content: "Explain fractions", timestamp: 1 },
		{ role: "assistant", id: "reply-1", content: [{ type: "text", text: "Here you go." }], api: "antigravity-acp", provider: "antigravity", model: "gemini-3-pro", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
	] as never);
	const response = await handleChatInput(chat.id, { type: "continue" }, build);
	assert.equal(response.status, 403);
	assert.equal(launches, before);
});

test("check connection is not a success if the agent died right after its session/new answer", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { garbageAfterNew: true });
	const runtime = new AntigravityRuntime({ launch: h.launch, tempBase });
	h.onTeardown(() => runtime.shutdown());
	const status = await checkAntigravityConnection(() => checkAntigravityAgent(runtime));
	assert.equal(status.checkedAt, undefined);
	assert.match(status.problem ?? "", /could not read/);
	await h.assertNoChildren();
});

test("every failed check clears checkedAt, and a store that can't be written still answers with the problem", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	antigravityStore.update({ checkedAt: new Date().toISOString() });
	delete process.env.LH_AGY_BINARY; // not available: not installed
	const missing = await checkAntigravityConnection(async () => assert.fail("must not probe"));
	assert.equal(missing.checkedAt, undefined);
	assert.equal(antigravityStore.read().checkedAt, undefined, "cleared on the not-available branch too");

	state({ switchOn: true, enabled: true, installed: true });
	const original = antigravityStore.update;
	t.after(() => { antigravityStore.update = original; });
	const logged: unknown[] = [];
	const originalError = console.error;
	console.error = (...args: unknown[]) => { logged.push(args); };
	t.after(() => { console.error = originalError; });
	antigravityStore.update = () => { throw new Error("EACCES: read-only data folder"); };
	const failed = await checkAntigravityConnection(async () => { throw new AcpRpcError(-32000, "Authentication required"); });
	assert.match(failed.problem ?? "", /Not signed in/);
	const viaRoute = await antigravityResponse(request("POST", { action: "check" }), {
		check: () => checkAntigravityConnection(async () => { throw new AcpRpcError(-32000, "Authentication required"); }),
		status: antigravityStatus, setEnabled: () => {},
	});
	assert.equal(viaRoute.status, 200);
	assert.match((await viaRoute.json()).problem, /Not signed in/);
	assert(!JSON.stringify(logged).includes("EACCES"));
});

test("tools switch off: a continue whose last cause is automatic (a job result) is refused before any spawn", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const previous = process.env.LH_ANTIGRAVITY_TOOLS;
	process.env.LH_ANTIGRAVITY_TOOLS = "0";
	t.after(() => { if (previous === undefined) delete process.env.LH_ANTIGRAVITY_TOOLS; else process.env.LH_ANTIGRAVITY_TOOLS = previous; });
	const before = launches;
	const chat = lessonChat("Antigravity automatic continue");
	chatStore.saveMessages(chat.id, [
		{ role: "user", id: "learner-1", content: "Research fractions", timestamp: 1 },
		{ role: "assistant", id: "reply-1", content: [{ type: "text", text: "Started a job." }], api: "antigravity-acp", provider: "antigravity", model: "gemini-3-pro", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
		{ role: "custom", id: "steer-1", customType: "subagent-steer", content: "Job finished.", display: false, timestamp: 3 },
	] as never);
	const response = await handleChatInput(chat.id, { type: "continue" }, build);
	assert.equal(response.status, 403);
	assert.equal(launches, before);
});

test("the stream as the chat's compaction summarizer calls it (runSubagent, no tools, one turn)", async (t) => {
	// Production ensureCompacted returns early under NODE_ENV=test unless a summarizer is injected
	// (src/server/compaction.ts:345), so this drives the same call subagentSummarizer makes, with the
	// chat's compaction engine (piEngineForSpec(spec, true)), rather than ensureCompacted itself.
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { prompt: [{ text: "Summary: fractions." }] });
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const { text } = await runSubagent([], { role: "researcher" as never, prompt: "Summarize the span.", engine: piEngineForSpec(SPEC, true), systemPrompt: "You are the session-compaction summarizer.", bypassWorkerRequestAdmission: true });
	assert.equal(text, "Summary: fractions.");
	const prompt = h.received().find((m) => m.method === "session/prompt")!.params as { prompt: { text: string }[] };
	assert.match(JSON.stringify(prompt), /Summarize the span/);
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("store: only `enabled: true` opts in; garbage is sanitized", () => {
	const file = path.join(directory, "sanitize.json");
	fs.writeFileSync(file, JSON.stringify({ version: 1, enabled: "true", models: [{ id: "a" }, { id: "a" }, { id: 3 }, null], agentVersion: "1.5", checkedAt: "never" }));
	assert.deepEqual(createAntigravityStore(file).read(), { version: 1, enabled: false, models: [{ id: "a", name: "a", levels: [] }] });
	fs.writeFileSync(file, "{not json");
	assert.deepEqual(createAntigravityStore(file).read(), { version: 1, enabled: false, models: [] });
});

test("route protections: cross-site, foreign origin and missing header are refused; bad bodies are 400", async () => {
	state({ switchOn: true, enabled: false, installed: true });
	for (const headers of [{ origin: "https://attacker.invalid" }, { "sec-fetch-site": "cross-site" }, { "x-learnharness-antigravity": "" }] as Record<string, string>[]) {
		const response = await antigravityResponse(new Request("http://localhost:3000/api/antigravity", { headers: { "x-learnharness-antigravity": "1", ...headers } }));
		assert.equal(response.status, 403, JSON.stringify(headers));
	}
	for (const body of [{ enabled: "yes" }, { enabled: true, extra: 1 }, []]) assert.equal((await antigravityResponse(request("PUT", body))).status, 400);
	assert.equal((await antigravityResponse(request("POST", { action: "go" }))).status, 400);
	assert.equal((await antigravityResponse(request("DELETE"))).status, 405);
	assert.equal(antigravityStore.read().enabled, false);
	const on = await antigravityResponse(request("PUT", { enabled: true }));
	assert.equal((await on.json()).enabled, true);
});

test("check connection closes its throwaway session however it ends, and rejects an empty session id", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const failing = mockHarness(t, { setConfigError: { configId: "model", code: -32000, message: "Authentication required" } });
	const runtime = new AntigravityRuntime({ launch: failing.launch, tempBase });
	failing.onTeardown(() => runtime.shutdown());
	const status = await checkAntigravityConnection(() => checkAntigravityAgent(runtime));
	assert.match(status.problem ?? "", /Not signed in/);
	await waitFor(() => failing.methods().includes("session/close"), 3000, "session/close after a failed discovery");

	const empty = mockHarness(t, { emptySessionId: true });
	const second = new AntigravityRuntime({ launch: empty.launch, tempBase });
	empty.onTeardown(() => second.shutdown());
	await assert.rejects(checkAntigravityAgent(second), (error: Error) => error.message === "Antigravity sent output LearnHarness could not read, so it was stopped.");
	assert(!empty.methods().includes("session/set_config_option") && !empty.methods().includes("session/close"), "nothing is sent for an empty id");
	await empty.assertNoChildren();
});

test("a check without an agent version clears the stored one; a superseded check changes nothing; a disabled check writes nothing", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	antigravityStore.update({ agentVersion: "1.5.15" });
	const h = mockHarness(t, { noAgentVersion: true });
	const runtime = new AntigravityRuntime({ launch: h.launch, tempBase });
	h.onTeardown(() => runtime.shutdown());
	const fresh = await checkAntigravityConnection(() => checkAntigravityAgent(runtime));
	assert.equal(fresh.agentVersion, undefined);
	assert.equal(antigravityStore.read().agentVersion, undefined);

	// Check A is slow and then fails; check B starts later and succeeds: A's late failure is ignored.
	let failA!: (error: Error) => void;
	const slow = checkAntigravityConnection(() => new Promise((_resolve, reject) => { failA = reject; }));
	const newer = await checkAntigravityConnection(async () => ({ agentVersion: "1.5.15", models: [{ id: "m", name: "M", levels: [] }] }));
	assert.ok(newer.checkedAt);
	failA(new AcpRpcError(-32000, "Authentication required"));
	const late = await slow;
	assert.equal(late.problem, undefined, "the stale failure does not overwrite the newer result");
	assert.equal(antigravityStore.read().checkedAt, newer.checkedAt);

	// An opt-in change also supersedes a running check.
	let passC!: () => void;
	const running = checkAntigravityConnection(() => new Promise((resolve) => { passC = () => resolve({ agentVersion: "9.9.9", models: [] }); }));
	await antigravityResponse(request("PUT", { enabled: true }));
	passC();
	await running;
	assert.equal(antigravityStore.read().agentVersion, "1.5.15", "the superseded success was not recorded");

	// Disabled: the check writes nothing.
	antigravityStore.update({ enabled: false });
	const before = antigravityStore.read().checkedAt;
	await checkAntigravityConnection(async () => assert.fail("must not probe"));
	assert.equal(antigravityStore.read().checkedAt, before);
});

test("turning Antigravity off through the API stops the agent, but lets a streaming reply finish first", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { prompt: [{ text: "slow" }, { sleepMs: 400 }, { text: " reply" }] });
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const connection = await spyRuntime.connect();
	assert.equal((await antigravityResponse(request("PUT", { enabled: false }))).status, 200);
	await connection.closed;
	assert.equal(connection.alive, false, "no turn in flight: stopped at once");

	antigravityStore.update({ enabled: true });
	const chat = lessonChat("Antigravity switched off mid-reply");
	const response = await handleChatInput(chat.id, { type: "text", text: "hi" }, build);
	assert.equal(response.status, 200);
	await waitFor(() => h.methods().filter((m) => m === "session/prompt").length === 1, 5000, "the reply is streaming");
	const live = spyRuntime.connection!;
	assert.equal((await antigravityResponse(request("PUT", { enabled: false }))).status, 200);
	assert.equal(live.alive, true, "the streaming reply is not cut off");
	const handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	const reply = chatStore.getChat(chat.id)!.messages.findLast((m) => (m as { role?: string }).role === "assistant") as { content: { text?: string }[] };
	assert.equal(reply.content.map((b) => b.text ?? "").join(""), "slow reply");
	await live.closed;
	await h.assertNoChildren();
});

test("off then on again while a reply streams: the process survives the reply and the next turn reuses it", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { prompt: [{ text: "slow" }, { sleepMs: 400 }, { text: " reply" }] });
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const chat = lessonChat("Antigravity off and on mid-reply");
	assert.equal((await handleChatInput(chat.id, { type: "text", text: "hi" }, build)).status, 200);
	await waitFor(() => h.methods().filter((m) => m === "session/prompt").length === 1, 5000, "the reply is streaming");
	const live = spyRuntime.connection!;
	assert.equal((await antigravityResponse(request("PUT", { enabled: false }))).status, 200);
	assert.equal((await antigravityResponse(request("PUT", { enabled: true }))).status, 200);
	let handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(live.alive, true, "the re-enabled provider kept its process");
	const spawnsBefore = h.spawns;
	assert.equal((await handleChatInput(chat.id, { type: "text", text: "again" }, build)).status, 200);
	handle = runningTurn(chat.id);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chat.id), 5000, "second turn settled");
	assert.equal(h.spawns, spawnsBefore, "the next turn reused the process");
	assert.equal(spyRuntime.connection, live);
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("9. through the chat handler and the real chat store: the second learner turn sends only the second message, on the same agent session", async (t) => {
	const reuse = process.env.LH_ANTIGRAVITY_REUSE !== "0";
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t);
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const chat = lessonChat("Antigravity session reuse");
	for (const text of ["What is a fraction?", "And a decimal?"]) {
		assert.equal((await handleChatInput(chat.id, { type: "text", text }, build)).status, 200);
		const handle = runningTurn(chat.id);
		if (handle) await new Response(handle.subscribe()).text();
		await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	}
	const prompts = h.log().filter((entry) => entry.kind === "prompt") as unknown as { sessionId: string; n: number; texts: string[] }[];
	assert.equal(prompts.length, 2);
	if (reuse) {
		assert.equal(h.methods().filter((m) => m === "session/new").length, 1, "one agent session for the lesson");
		assert.equal(prompts[1]!.sessionId, prompts[0]!.sessionId);
		assert.deepEqual(prompts[1]!.texts, ["And a decimal?"]);
	} else {
		// Switched off: today's behaviour, a fresh session with the whole conversation every turn.
		assert.equal(h.methods().filter((m) => m === "session/new").length, 2);
		assert.notEqual(prompts[1]!.sessionId, prompts[0]!.sessionId);
		assert.match(prompts[1]!.texts.at(-1)!, /\[user\]\nWhat is a fraction\?[\s\S]*\[user\]\nAnd a decimal\?/);
	}
	const replies = chatStore.getChat(chat.id)!.messages.filter((m) => (m as { role?: string }).role === "assistant");
	assert.equal(replies.length, 2);
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("reuse survives a reply with thinking: the saved message keeps the thought text the fingerprint includes", async (t) => {
	const reuse = process.env.LH_ANTIGRAVITY_REUSE !== "0";
	state({ switchOn: true, enabled: true, installed: true });
	const h = mockHarness(t, { prompt: [{ thought: "Let me think about fractions." }, { text: "A fraction is part of a whole." }] });
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	const chat = lessonChat("Antigravity reuse with thinking");
	for (const text of ["What is a fraction?", "Give me an example."]) {
		assert.equal((await handleChatInput(chat.id, { type: "text", text }, build)).status, 200);
		const handle = runningTurn(chat.id);
		if (handle) await new Response(handle.subscribe()).text();
		await waitFor(() => !runningTurn(chat.id), 5000, "turn settled");
	}
	const saved = chatStore.getChat(chat.id)!.messages.find((m) => (m as { role?: string }).role === "assistant") as { content: { type: string; thinking?: string }[] };
	assert.deepEqual(saved.content.filter((b) => b.type === "thinking").map((b) => b.thinking), ["Let me think about fractions."], "the thinking block is stored verbatim");
	const prompts = h.log().filter((entry) => entry.kind === "prompt") as unknown as { sessionId: string; texts: string[] }[];
	assert.equal(prompts.length, 2);
	if (reuse) {
		assert.equal(prompts[1]!.sessionId, prompts[0]!.sessionId, "the second turn reused the session");
		assert.deepEqual(prompts[1]!.texts, ["Give me an example."]);
	} else assert.notEqual(prompts[1]!.sessionId, prompts[0]!.sessionId);
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

/** A finished job's result as the wake pipeline delivers it, and the prober→teacher handoff. */
const jobSteer = (id: string) => ({ id: `steer_${id}`, role: "custom", customType: "subagent-steer", content: "RESEARCH DELIVERY: fractions are parts of a whole.", display: true, details: { jobId: id, kind: "research", toolCallId: `t_${id}`, result: {} }, timestamp: Date.now() });
const handoff = (chatId: string) => ({ id: `steer_probe_${chatId}`, role: "custom", customType: "probe-handoff", content: "PROBE HANDOFF: start teaching.", display: true, details: { chatId }, timestamp: Date.now() });

async function settledPrompt(chatId: string, response: Response, h: ReturnType<typeof mockHarness>) {
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	await waitFor(() => !runningTurn(chatId), 5000, "turn settled");
	return JSON.stringify(h.received().filter((m) => m.method === "session/prompt").at(-1));
}

test("tools switch on: a job-result steer and the probe handoff steer start a turn on an Antigravity lesson; the background continue after a job result too", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	const previous = process.env.LH_ANTIGRAVITY_TOOLS;
	delete process.env.LH_ANTIGRAVITY_TOOLS;
	t.after(() => { if (previous !== undefined) process.env.LH_ANTIGRAVITY_TOOLS = previous; });
	const h = mockHarness(t);
	h.onTeardown(() => spyRuntime.shutdown());
	launchReal = h.launch;
	for (const [what, steer] of [["job result", (id: string) => jobSteer(id)], ["probe handoff", (id: string) => handoff(id)]] as const) {
		const chat = lessonChat(`Antigravity ${what}`);
		chatStore.saveMessages(chat.id, [{ role: "user", id: "learner-1", content: "Teach me fractions", timestamp: 1 } as never]);
		const message = steer(chat.id);
		const prompt = await settledPrompt(chat.id, await handleChatInput(chat.id, { type: "steers", steers: [message as never] }, build), h);
		assert.match(prompt, what === "job result" ? /RESEARCH DELIVERY/ : /PROBE HANDOFF/, what);
	}
	const chat = lessonChat("Antigravity background continue");
	chatStore.saveMessages(chat.id, [
		{ role: "user", id: "learner-1", content: "Research fractions", timestamp: 1 },
		{ role: "assistant", id: "reply-1", content: [{ type: "text", text: "Started a job." }], api: "antigravity-acp", provider: "antigravity", model: "gemini-3-pro", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
		{ ...jobSteer("bg"), timestamp: 3 },
	] as never);
	assert.match(await settledPrompt(chat.id, await handleChatInput(chat.id, { type: "continue" }, build), h), /RESEARCH DELIVERY/);
	// With the helpers switch off a job pinned to an Antigravity model is still refused.
	await withHelpers(false, () => assert.equal(providerKeyPresent("antigravity"), false));
	spyRuntime.shutdown();
	await h.assertNoChildren();
});

test("the helper admission refreshes key provenance first, as the lesson door does", async (t) => {
	state({ switchOn: true, enabled: true, installed: true });
	t.after(() => { authStore.deleteAuthVar("OPENAI_API_KEY"); delete process.env.OPENAI_API_KEY; authEnvRecord().fillGap.delete("OPENAI_API_KEY"); });
	authStore.setAuthVar("OPENAI_API_KEY", "sk-file-only-fixture");
	await withHelpers(true, () => assert.equal(providerKeyPresent("antigravity"), true));
	assert.equal(authEnvRecord().fillGap.has("OPENAI_API_KEY"), true, "initAuthEnv ran on the helper admission path");
	assert.equal(externalCliEnv().OPENAI_API_KEY, undefined, "and the agent's environment leaves it out");
});
