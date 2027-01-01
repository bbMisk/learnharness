"use client";
/** Settings → Providers → Accounts: several accounts per provider, each with a name, an accent color and its own profile folder. */
import { useState, type FormEvent } from "react";
import { PlusIcon } from "lucide-react";
import {
	ACCOUNT_BADGE_COLORS,
	ANTIGRAVITY_PROVIDER,
	badgeLetterFromName,
	CHATGPT_PROVIDER,
	CLAUDE_CODE_PROVIDER,
	DEFAULT_ACCOUNT_ID,
	defaultBadgeFor,
	isAccountProviderKind,
	type AccountBadgeColor,
	type AccountFolder,
	type AccountProviderKind,
	type CatalogProvider,
	type CatalogProviderDisplayMeta,
	type ModelCatalogResponse,
	type ModelPickerApiResponse,
	type ProviderAccountStatus,
} from "@/src/core";
import { badgeColorClass, ProviderIcon } from "@/components/provider-icon";
import { Button } from "@/components/ui/button";
import { runModelPickerAccountAction } from "@/components/use-model-picker-config";
import { SettingsGroup, Toggle } from "./controls";
import type { PendingAction } from "./model-picker-settings";

type ProviderMeta = Record<string, CatalogProviderDisplayMeta>;
type AntigravityStatus = Extract<ProviderAccountStatus, { provider: typeof ANTIGRAVITY_PROVIDER }>;

const FIELD =
	"h-7 min-w-0 rounded-sm border border-border bg-background px-2 text-xs text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-muted-foreground/60";
const FOLDER_FIELD = `${FIELD} w-full font-mono text-[11px]`;
const NOTE = "text-[11px] text-muted-foreground";

interface KindCopy {
	label: string;
	defaultColor: AccountBadgeColor | undefined;
	/** How a CLI account's profile folder reads and saves. Absent when accounts come from a sign-in. */
	folder?: { label: string; editHint: string; addHint: string; note: string; toSettings: (folder: string) => AccountFolder };
}

const KINDS: Record<AccountProviderKind, KindCopy> = {
	[CLAUDE_CODE_PROVIDER]: {
		label: "Claude Code",
		defaultColor: "orange",
		folder: {
			label: "Claude Code config directory",
			editHint: "CLAUDE_CONFIG_DIR path (e.g. ~/.claude-gmail)",
			addHint: "Config folder (optional, e.g. ~/.claude-gmail — blank creates a new isolated folder)",
			note: "Keeps .claude.json and .claude separate via CLAUDE_CONFIG_DIR. Authenticate new folders in your terminal with CLAUDE_CONFIG_DIR=<folder> claude.",
			toSettings: (configDir) => ({ configDir }),
		},
	},
	[ANTIGRAVITY_PROVIDER]: {
		label: "Antigravity",
		defaultColor: "purple",
		folder: {
			label: "Antigravity app data directory",
			editHint: "Antigravity --app-data-dir path",
			addHint: "App data folder (optional — blank creates an isolated agy folder)",
			note: "Runs agy acp with an isolated --app-data-dir. After adding, click Sign in and Check.",
			toSettings: (appDataDir) => ({ appDataDir }),
		},
	},
	[CHATGPT_PROVIDER]: { label: "ChatGPT", defaultColor: undefined },
};

const keyOf = (account: { provider: string; id: string }) => `${account.provider}:${account.id}`;

function folderOf(account: ProviderAccountStatus): string {
	switch (account.provider) {
		case CLAUDE_CODE_PROVIDER:
			return account.settings.configDir ?? "";
		case ANTIGRAVITY_PROVIDER:
			return account.settings.appDataDir ?? "";
		case CHATGPT_PROVIDER:
			return "";
	}
}

/** The account a connected catalog provider stands for, when it can be customized here: both
 *  CLIs' default account and every ChatGPT account. Added CLI accounts are listed from storage. */
function catalogAccount(provider: CatalogProvider, meta: CatalogProviderDisplayMeta | undefined): { kind: AccountProviderKind; id: string } | undefined {
	if (!provider.keyPresent) return undefined;
	if (provider.id === CHATGPT_PROVIDER || meta?.baseProvider === CHATGPT_PROVIDER) {
		return { kind: CHATGPT_PROVIDER, id: meta?.accountId ?? DEFAULT_ACCOUNT_ID };
	}
	return isAccountProviderKind(provider.id) ? { kind: provider.id, id: DEFAULT_ACCOUNT_ID } : undefined;
}

function customizableAccounts(stored: readonly ProviderAccountStatus[], catalog: ModelCatalogResponse | undefined, providerMeta: ProviderMeta): ProviderAccountStatus[] {
	const byKey = new Map(stored.map((account) => [keyOf(account), account]));
	const listed: ProviderAccountStatus[] = [];
	for (const provider of catalog?.providers ?? []) {
		const meta = providerMeta[provider.id];
		const account = catalogAccount(provider, meta);
		if (!account) continue;
		const { kind, id } = account;
		const name = meta?.label ?? KINDS[kind].label;
		const fallback = defaultBadgeFor(name, listed.length);
		const unsaved = {
			id,
			providerId: provider.id,
			name,
			badge: meta?.badge ?? fallback.badge,
			accentColor: meta?.badgeColor ?? KINDS[kind].defaultColor ?? fallback.color,
			enabled: true,
			isDefault: true,
		};
		listed.push(
			byKey.get(keyOf({ provider: kind, id })) ??
				(kind === CHATGPT_PROVIDER
					? { ...unsaved, provider: kind, settings: meta?.accountId ? { registrationId: meta.accountId } : {} }
					: { ...unsaved, provider: kind, settings: {} }),
		);
	}
	return [...listed, ...stored.filter((account) => !account.isDefault && account.provider !== CHATGPT_PROVIDER)];
}

function AccentColorPicker({ value, onChange, disabled, testidPrefix }: {
	value: AccountBadgeColor;
	onChange: (color: AccountBadgeColor) => void;
	disabled: boolean;
	testidPrefix: string;
}) {
	return (
		<div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Accent color">
			{ACCOUNT_BADGE_COLORS.map((color) => (
				<button
					key={color}
					type="button"
					role="radio"
					aria-checked={value === color}
					aria-label={color}
					data-testid={`${testidPrefix}-color-${color}`}
					disabled={disabled}
					onClick={() => onChange(color)}
					className={`size-5 rounded-full transition-transform ${badgeColorClass(color)} ${
						value === color ? "scale-110 ring-2 ring-foreground ring-offset-2 ring-offset-card" : "opacity-75 hover:opacity-100"
					}`}
				/>
			))}
		</div>
	);
}

export function ProviderAccountsGroup({ admin, catalog, providerMeta, pending }: {
	admin: ModelPickerApiResponse;
	catalog: ModelCatalogResponse | undefined;
	providerMeta: ProviderMeta;
	pending: PendingAction;
}) {
	const [editingKey, setEditingKey] = useState<string | null>(null);
	const accounts = customizableAccounts(admin.accounts, catalog, providerMeta);
	return (
		<SettingsGroup label="Accounts" testid="fork-provider-accounts">
			<p className="text-xs leading-relaxed text-muted-foreground">
				Add multiple accounts from the same provider and customize each account’s name and accent color to tell them apart in the model picker.
			</p>
			{pending.error && (
				<p role="alert" data-testid="model-picker-settings-error" className="text-xs text-error">
					{pending.error}
				</p>
			)}
			{accounts.length > 0 && (
				<div className="flex flex-col divide-y divide-border/50" data-testid="provider-accounts-list">
					{accounts.map((account) => (
						<div key={keyOf(account)} data-testid={`account-row-${account.providerId}`} className="py-2">
							{editingKey === keyOf(account) ? (
								<AccountEditor account={account} pending={pending} onClose={() => setEditingKey(null)} />
							) : (
								<AccountRow account={account} pending={pending} onEdit={() => setEditingKey(keyOf(account))} />
							)}
						</div>
					))}
				</div>
			)}
			<AddAccount antigravityAvailable={admin.antigravityAvailable} pending={pending} />
		</SettingsGroup>
	);
}

function AccountEditor({ account, pending, onClose }: { account: ProviderAccountStatus; pending: PendingAction; onClose: () => void }) {
	const [name, setName] = useState(account.name);
	const [accentColor, setAccentColor] = useState(account.accentColor);
	const [folder, setFolder] = useState(() => folderOf(account));
	const folderCopy = account.isDefault ? undefined : KINDS[account.provider].folder;
	const busy = pending.busyKey !== null;

	const save = () =>
		pending.run(`edit:${keyOf(account)}`, async () => {
			const settings = folder.trim() ? folderCopy?.toSettings(folder.trim()) : undefined;
			const { provider, id } = account;
			await runModelPickerAccountAction({ action: "updateAccount", provider, id, name: name.trim(), accentColor, ...(settings ? { settings } : {}) });
			onClose();
		});

	return (
		<div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/20 p-2.5">
			<div className="flex items-center gap-2">
				<ProviderIcon provider={account.providerId} badge={badgeLetterFromName(name || account.name)} badgeColor={accentColor} size="md" />
				<input
					type="text"
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder="Account name"
					aria-label="Account name"
					data-testid={`account-edit-name-${account.providerId}`}
					className={`${FIELD} flex-1`}
				/>
			</div>
			<div className="flex items-center justify-between gap-2">
				<span className={NOTE}>Accent color</span>
				<AccentColorPicker value={accentColor} onChange={setAccentColor} disabled={busy} testidPrefix={`account-edit-${account.providerId}`} />
			</div>
			{folderCopy && (
				<input
					type="text"
					value={folder}
					onChange={(e) => setFolder(e.target.value)}
					placeholder={folderCopy.editHint}
					aria-label={folderCopy.label}
					className={FOLDER_FIELD}
				/>
			)}
			<div className="flex items-center justify-end gap-2">
				<Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				<Button
					type="button"
					size="xs"
					variant="outline"
					data-testid={`account-edit-save-${account.providerId}`}
					disabled={busy || !name.trim()}
					onClick={() => void save()}
				>
					Save
				</Button>
			</div>
		</div>
	);
}

function antigravityNote(account: AntigravityStatus): string {
	if (account.signingIn) return "Signing in… finish in the browser window Antigravity opened.";
	if (account.problem) return account.problem;
	const { checkedAt, agentVersion } = account.settings;
	if (!checkedAt) return account.installed ? "Not checked yet" : "agy not installed";
	const count = account.models ?? 0;
	return `Connected · ${count} model${count === 1 ? "" : "s"}${agentVersion ? ` · agy ${agentVersion}` : ""}`;
}

function AccountNote({ account }: { account: ProviderAccountStatus }) {
	if (account.isDefault) return null;
	if (account.provider === ANTIGRAVITY_PROVIDER) return <div className={NOTE}>{antigravityNote(account)}</div>;
	if (account.provider !== CLAUDE_CODE_PROVIDER || !account.settings.configDir) return null;
	return (
		<div className={`truncate font-mono ${NOTE}`}>
			{account.settings.configDir}
			{account.dirExists === false ? " · folder not found yet" : ""}
		</div>
	);
}

function AntigravityActions({ account, pending }: { account: AntigravityStatus; pending: PendingAction }) {
	const { id, providerId } = account;
	const disabled = pending.busyKey !== null || !account.installed;
	return (
		<>
			<Button
				type="button"
				size="xs"
				variant="outline"
				data-testid={`account-check-${providerId}`}
				disabled={disabled}
				onClick={() => void pending.run(`check:${id}`, () => runModelPickerAccountAction({ action: "checkAntigravityAccount", id }))}
			>
				{pending.busyKey === `check:${id}` ? "Checking…" : "Check"}
			</Button>
			<Button
				type="button"
				size="xs"
				variant="ghost"
				data-testid={`account-signin-${providerId}`}
				disabled={disabled || account.signingIn}
				onClick={() => void pending.run(`signin:${id}`, () => runModelPickerAccountAction({ action: "signInAntigravityAccount", id }))}
			>
				Sign in
			</Button>
		</>
	);
}

function AccountRow({ account, pending, onEdit }: { account: ProviderAccountStatus; pending: PendingAction; onEdit: () => void }) {
	const { provider, id, providerId } = account;
	const busy = pending.busyKey !== null;
	return (
		<div className="flex flex-wrap items-center justify-between gap-2">
			<div className="flex min-w-0 items-center gap-2.5">
				<ProviderIcon provider={providerId} badge={account.badge} badgeColor={account.accentColor} size="md" />
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<span className="truncate font-prose text-(length:--lh-prose-size) text-foreground">{account.name}</span>
						<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{KINDS[provider].label}</span>
					</div>
					<AccountNote account={account} />
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				{!account.isDefault && account.provider === ANTIGRAVITY_PROVIDER && account.enabled && (
					<AntigravityActions account={account} pending={pending} />
				)}
				{!account.isDefault && (
					<Toggle
						label={`Enable ${account.name}`}
						checked={account.enabled}
						disabled={busy}
						onChange={(enabled) =>
							void pending.run(`toggle:${keyOf(account)}`, () => runModelPickerAccountAction({ action: "updateAccount", provider, id, enabled }))
						}
					/>
				)}
				<Button type="button" size="xs" variant="ghost" data-testid={`account-edit-${providerId}`} disabled={busy} onClick={onEdit}>
					Edit
				</Button>
				{!account.isDefault && <RemoveButton account={account} pending={pending} />}
			</div>
		</div>
	);
}

/** Two clicks: the first asks, the second removes. */
function RemoveButton({ account, pending }: { account: ProviderAccountStatus; pending: PendingAction }) {
	const [confirming, setConfirming] = useState(false);
	const { provider, id, providerId } = account;
	const onClick = () => {
		setConfirming(!confirming);
		if (confirming) void pending.run(`delete:${keyOf(account)}`, () => runModelPickerAccountAction({ action: "deleteAccount", provider, id }));
	};
	return (
		<Button
			type="button"
			size="xs"
			variant="ghost"
			data-testid={`account-delete-${providerId}`}
			disabled={pending.busyKey !== null}
			className={confirming ? "text-error hover:text-error" : "text-muted-foreground hover:text-error"}
			onClick={onClick}
		>
			{confirming ? "Confirm remove" : "Remove"}
		</Button>
	);
}

interface AccountDraft {
	provider: AccountProviderKind;
	name: string;
	accentColor: AccountBadgeColor;
	folder: string;
}

function AddAccount({ antigravityAvailable, pending }: { antigravityAvailable: boolean; pending: PendingAction }) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<AccountDraft>({ provider: CLAUDE_CODE_PROVIDER, name: "", accentColor: "purple", folder: "" });
	const edit = (patch: Partial<AccountDraft>) => setDraft((current) => ({ ...current, ...patch }));
	const { folder: folderCopy } = KINDS[draft.provider];
	const busy = pending.busyKey !== null;

	if (!open) {
		return (
			<div>
				<Button
					type="button"
					size="xs"
					variant="outline"
					data-testid="add-account-open"
					onClick={() => {
						setOpen(true);
						pending.clearError();
					}}
					className="gap-1"
				>
					<PlusIcon className="size-3.5" />
					Add account
				</Button>
			</div>
		);
	}

	const submit = (e: FormEvent) => {
		e.preventDefault();
		const { provider, accentColor } = draft;
		const name = draft.name.trim();
		const folder = draft.folder.trim();
		if (!name || !folderCopy) return;
		void pending.run("add-account", async () => {
			await runModelPickerAccountAction({ action: "addAccount", provider, name, accentColor, settings: folder ? folderCopy.toSettings(folder) : {} });
			setOpen(false);
			edit({ name: "", folder: "" });
		});
	};

	return (
		<form
			onSubmit={submit}
			data-testid="add-account-form"
			className="mt-2 flex flex-col gap-2.5 rounded-md border border-border bg-muted/20 p-3 text-xs"
		>
			<div className="flex flex-wrap items-center gap-2">
				<select
					aria-label="Provider type"
					data-testid="add-account-provider"
					value={draft.provider}
					onChange={(e) => {
						if (isAccountProviderKind(e.target.value)) edit({ provider: e.target.value });
					}}
					className={FIELD}
				>
					<option value={CLAUDE_CODE_PROVIDER}>Claude Code</option>
					{antigravityAvailable && <option value={ANTIGRAVITY_PROVIDER}>Antigravity</option>}
					<option value={CHATGPT_PROVIDER}>ChatGPT</option>
				</select>
				<ProviderIcon provider={draft.provider} badge={badgeLetterFromName(draft.name || "A")} badgeColor={draft.accentColor} size="md" />
				<input
					type="text"
					value={draft.name}
					onChange={(e) => edit({ name: e.target.value })}
					placeholder="Display name (e.g. Work, Personal, Gmail)"
					aria-label="Account display name"
					data-testid="add-account-name"
					autoFocus
					className={`${FIELD} flex-1`}
				/>
			</div>
			{folderCopy ? (
				<>
					<div className="flex items-center justify-between gap-2">
						<span className={NOTE}>Accent color (badge derives from name)</span>
						<AccentColorPicker value={draft.accentColor} onChange={(accentColor) => edit({ accentColor })} disabled={busy} testidPrefix="add-account" />
					</div>
					<div className="flex flex-col gap-1">
						<input
							type="text"
							value={draft.folder}
							onChange={(e) => edit({ folder: e.target.value })}
							placeholder={folderCopy.addHint}
							aria-label="Account data folder"
							data-testid="add-account-folder"
							className={FOLDER_FIELD}
						/>
						<p className={NOTE}>{folderCopy.note}</p>
					</div>
				</>
			) : (
				<p className={`${NOTE} leading-relaxed`}>
					Sign in additional ChatGPT accounts under <strong>Subscriptions → ChatGPT → Manage… → Add accounts</strong>. Every connected ChatGPT
					account appears automatically above, where you can set its display name and accent color.
				</p>
			)}
			<div className="flex items-center justify-end gap-2">
				<Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
					Cancel
				</Button>
				{folderCopy && (
					<Button type="submit" size="xs" variant="outline" data-testid="add-account-submit" disabled={busy || !draft.name.trim()}>
						{pending.busyKey === "add-account" ? "Adding…" : "Add account"}
					</Button>
				)}
			</div>
		</form>
	);
}
