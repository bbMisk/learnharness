/** /api/model-picker end to end against a throwaway data root: every account
 *  action, each refusal, and the saved file format. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-picker-http-"));
process.env.LH_DATA_DIR = path.join(root, "data");
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const { modelPickerResponse } = await import("../src/server/model-picker-config.ts");
const file = path.join(process.env.LH_DATA_DIR, "model-picker.json");

after(() => fs.rmSync(root, { recursive: true, force: true }));
beforeEach(() => fs.rmSync(file, { force: true }));

const ORIGIN = "http://localhost:3000";
async function call(method: string, body?: unknown, headers: Record<string, string> = {}) {
	const response = await modelPickerResponse(
		new Request(`${ORIGIN}/api/model-picker`, {
			method,
			headers: { "Content-Type": "application/json", ...headers },
			...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
		}),
	);
	assert.equal(response.headers.get("cache-control"), "no-store");
	return { status: response.status, body: await response.json() };
}
const post = (body: unknown) => call("POST", body);

it("starts empty and stores preferences, leaving untouched fields alone", async () => {
	const empty = { version: 1, favorites: [], hiddenModels: {}, modelOrder: {}, accounts: [] };
	assert.deepEqual((await call("GET")).body.config, empty);
	await call("PUT", { favorites: [{ provider: "openai", id: "a" }, { provider: "bad:colon", id: "x" }] });
	await call("PUT", { hiddenModels: { openai: ["b", "b", ""], empty: [] } });
	const { status, body } = await call("PUT", { modelOrder: { openai: ["c"] }, accounts: [{ id: "ignored" }] });
	assert.equal(status, 200);
	const want = { ...empty, favorites: [{ provider: "openai", id: "a" }], hiddenModels: { openai: ["b"] }, modelOrder: { openai: ["c"] } };
	assert.deepEqual(body.config, want);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), want);
});

it("adds one account per provider kind, each with its own settings", async () => {
	const claude = await post({ action: "addAccount", provider: "claude-code", name: " Gmail ", accentColor: "amber" });
	assert.equal(claude.status, 201);
	const managed = path.join(process.env.LH_DATA_DIR!, "claude-code-accounts", "gmail");
	assert.deepEqual(claude.body.config.accounts, [
		{ id: "gmail", provider: "claude-code", name: "Gmail", accentColor: "amber", enabled: true, settings: { configDir: managed } },
	]);
	assert.ok(fs.statSync(managed).isDirectory());
	assert.deepEqual(claude.body.accounts, [
		{ id: "gmail", provider: "claude-code", providerId: "claude-code@gmail", name: "Gmail", badge: "G", accentColor: "amber", enabled: true, isDefault: false, settings: { configDir: managed }, dirExists: true },
	]);

	const missing = path.join(root, "not-created");
	const named = await post({ action: "addAccount", provider: "claude-code", name: "Gmail", settings: { configDir: missing } });
	assert.equal(named.body.accounts[1].id, "gmail-2");
	assert.equal(named.body.accounts[1].dirExists, false);
	assert.equal(fs.existsSync(missing), false, "a folder the learner names is never created for Claude Code");

	const dir = path.join(root, "agy");
	const agy = await post({ action: "addAccount", provider: "antigravity", name: "Work", settings: { appDataDir: dir } });
	assert.deepEqual(agy.body.config.accounts[2].settings, { appDataDir: dir, models: [] });
	assert.ok(fs.statSync(dir).isDirectory());
	assert.equal(agy.body.accounts[2].models, 0);
	assert.equal(typeof agy.body.accounts[2].installed, "boolean");

	const gpt = await post({ action: "addAccount", provider: "chatgpt", name: "Plan", id: "reg-1" });
	assert.deepEqual(gpt.body.config.accounts[3].settings, { registrationId: "reg-1" });
});

it("updates, customizes a default on first edit, and deletes with its preferences", async () => {
	await post({ action: "addAccount", provider: "claude-code", name: "Gmail" });
	await call("PUT", {
		favorites: [{ provider: "claude-code@gmail", id: "opus" }, { provider: "claude-code", id: "opus" }],
		hiddenModels: { "claude-code@gmail": ["haiku"], openai: ["b"] },
		modelOrder: { "claude-code@gmail": ["opus"] },
	});
	const updated = await post({ action: "updateAccount", provider: "claude-code", id: "gmail", name: "Mail", enabled: false, accentColor: "nope", settings: { configDir: " /tmp/x ", appDataDir: "/no" } });
	const account = updated.body.config.accounts[0];
	assert.deepEqual([account.name, account.enabled, account.settings], ["Mail", false, { configDir: "/tmp/x" }]);

	const customized = await post({ action: "updateAccount", provider: "chatgpt", id: "acct", name: "Main", accentColor: "cyan" });
	assert.deepEqual(customized.body.config.accounts[1], { id: "acct", provider: "chatgpt", name: "Main", accentColor: "cyan", enabled: true, settings: { registrationId: "acct" } });
	const byDefault = await post({ action: "updateAccount", provider: "antigravity", id: "default", name: "Neon" });
	assert.deepEqual(byDefault.body.config.accounts[2].settings, {});
	assert.equal("installed" in byDefault.body.accounts[2], false);

	const deleted = await post({ action: "deleteAccount", provider: "claude-code", id: "gmail" });
	assert.deepEqual(deleted.body.config.accounts.map((a: { id: string }) => a.id), ["acct", "default"]);
	assert.deepEqual(deleted.body.config.favorites, [{ provider: "claude-code", id: "opus" }]);
	assert.deepEqual(deleted.body.config.hiddenModels, { openai: ["b"] });
	assert.deepEqual(deleted.body.config.modelOrder, {});
});

it("refuses bad requests with the right status", async () => {
	const refusals: [unknown, number, string][] = [
		["not json", 400, "Expected a JSON object body."],
		[[], 400, "Expected a JSON object body."],
		[{ action: "nope" }, 400, 'Unknown action "nope".'],
		[{}, 400, 'Unknown action "".'],
		[{ action: "addAccount", provider: "openai", name: "x" }, 400, "Invalid provider kind."],
		[{ action: "addAccount", provider: "chatgpt", name: " " }, 400, "Account name is required."],
		[{ action: "updateAccount", provider: "chatgpt" }, 400, "Provider and account id are required."],
		[{ action: "updateAccount", provider: "chatgpt", id: "gone" }, 404, "Account not found."],
		[{ action: "deleteAccount", id: "x" }, 400, "Provider and account id are required."],
		[{ action: "checkAntigravityAccount" }, 400, "Account id is required."],
		[{ action: "signInAntigravityAccount", id: " " }, 400, "Account id is required."],
	];
	for (const [body, status, error] of refusals) assert.deepEqual(await post(body), { status, body: { error } });
	assert.equal((await call("DELETE", {})).status, 405);
	assert.equal((await call("PUT", {}, { "sec-fetch-site": "cross-site" })).status, 403);
	assert.equal((await call("PUT", {}, { origin: "http://evil.example" })).status, 403);
	assert.equal(fs.existsSync(file), false);
});

it("checking or signing in to an unknown account changes nothing", async () => {
	for (const action of ["checkAntigravityAccount", "signInAntigravityAccount"]) {
		const { status, body } = await post({ action, id: "gone" });
		assert.equal(status, 200);
		assert.deepEqual(body.accounts, []);
	}
});
