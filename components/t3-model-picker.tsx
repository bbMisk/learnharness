"use client";
/**
 * Fork-owned T3 Code-style 3-pane combined Model + Effort picker.
 *
 *  - Trigger pill: [ProviderIcon (+ accent badge)] [Short model name] [Effort]
 *  - Left rail: ★ Favorites, one icon per provider/account, Settings at the bottom.
 *  - Middle pane: search + visible models in the custom `modelOrder` (`hiddenModels` is a
 *    denylist, so new models appear automatically).
 *  - Right pane: the thinking levels of the model in hand, its default marked.
 *  - Choosing a model keeps the picker open on the effort column; choosing an effort closes it.
 *  - Keyboard: ←/→ move between rail ↔ list ↔ effort; ↑/↓ walk the active column; ⌘⇧↑/⌘⇧↓
 *    cycle providers; ⌘1–⌘9 jump to favorites; Esc closes.
 *  - Stacks vertically on narrow viewports (< sm).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { CheckIcon, SearchIcon, Settings2Icon, StarIcon } from "lucide-react";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	errorMessage,
	fuzzyScore,
	isChatGPTProvider,
	isModelFavorited,
	isModelVisible,
	readCatalogPicker,
	shortModelLabel,
	sortModelsByOrder,
	toggleFavorite,
	type CatalogPickerPayload,
	type FavoriteModel,
	type ModelCatalogEntry,
} from "@/src/core";
import { captureFocus, focusComposer, focusLost } from "@/components/focus-return";
import { isComposing } from "@/components/ime";
import { useInteractionLayers } from "@/components/interaction-layers";
import { MenuShell } from "@/components/menu-shell";
import { isInputShortcutScopeEligible } from "@/components/plugin-input-focus";
import { ProviderIcon } from "@/components/provider-icon";
import { ChatGPTSpeedIndicator } from "@/components/settings/chatgpt-connection";
import { useSettingsDialog } from "@/components/settings/settings-dialog";
import { defaultOrderLevel, populateLevel } from "@/components/thinking-default";
import { Hint } from "@/components/ui/hint";
import { prettyModel } from "@/components/usage-format";
import { saveModelPickerPreferences } from "@/components/use-model-picker-config";
import { useSessionModelSettings } from "@/components/use-session-model-settings";

const EFFORT_LABEL: Record<ThinkingLevel, string> = {
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra",
	max: "Max",
};

const FAVORITES_TAB = "__favorites__";
const EMPTY_PICKER: CatalogPickerPayload = { favorites: [], hiddenModels: {}, modelOrder: {} };
const ROW = "flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-muted";
const WALKED = "bg-accent/50 ring-1 ring-inset ring-border";

type Session = ReturnType<typeof useSessionModelSettings>;
type PickOptions = { level?: ThinkingLevel; closeAfter?: boolean };

const keyOf = (model: { provider: string; id: string }) => `${model.provider}:${model.id}`;
const testIdOf = (model: ModelCatalogEntry) => [model.provider, model.id].map((part) => part.replace(/[^a-z0-9-]/gi, "_")).join("-");
const clampIndex = (index: number, length: number) => Math.min(Math.max(index, 0), length - 1);
/** A model whose only level is "off" has no effort to choose or show. */
const hasEffort = (levels: readonly ThinkingLevel[]) => levels.some((level) => level !== "off");

/** Saved favorites with the learner's latest toggle shown before the server confirms it. */
function useFavorites(saved: FavoriteModel[]) {
	const [optimistic, setOptimistic] = useState<FavoriteModel[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => setOptimistic(null), [saved]);
	const favorites = optimistic ?? saved;
	const toggle = (model: ModelCatalogEntry) => {
		const next = toggleFavorite(favorites, model.provider, model.id);
		setOptimistic(next);
		setError(null);
		saveModelPickerPreferences({ favorites: next }).catch((err: unknown) => {
			setOptimistic(null);
			setError(errorMessage(err));
		});
	};
	return { favorites, toggle, error, clearError: () => setError(null) };
}

export function T3ModelControl({ chatId, onModelChange }: { chatId?: string | undefined; onModelChange?: ((model: string | undefined) => void) | undefined }) {
	const [open, setOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const closeAfterNextSave = useRef(false);
	const returnFocus = useRef<ReturnType<typeof captureFocus>>(null);
	const interactions = useInteractionLayers();

	const close = useCallback(() => {
		closeAfterNextSave.current = false;
		setOpen(false);
	}, []);
	const onSaved = useCallback(() => {
		if (closeAfterNextSave.current) close();
	}, [close]);
	const session = useSessionModelSettings({ chatId, onModelChange, onSaved });
	const { catalog, refresh, setError, effectiveId, effectiveProvider, entry, levels, effectiveLevel, applyLevel } = session;
	// Picker preferences ride on GET /api/models (zero extra requests on page load).
	const picker = readCatalogPicker(catalog) ?? EMPTY_PICKER;
	const favorites = useFavorites(picker.favorites);
	const { clearError } = favorites;

	const openPicker = () => {
		if (!document.activeElement?.closest("[data-lh-menu]")) returnFocus.current = captureFocus();
		closeAfterNextSave.current = false;
		setError(null);
		clearError();
		setOpen(true);
		refresh();
	};

	// Hand focus back where the picker found it.
	useEffect(() => {
		if (!open) return;
		return () => {
			if (focusLost() && !returnFocus.current?.(true)) focusComposer();
		};
	}, [open]);

	useShortcut("lh:kbd-open-model-picker", containerRef, openPicker);
	useShortcut("lh:kbd-cycle-thinking", containerRef, () => {
		const next = levels[((effectiveLevel === undefined ? -1 : levels.indexOf(effectiveLevel)) + 1) % levels.length];
		if (next !== undefined) applyLevel(next);
	});

	// MenuShell owns the popup layer and Escape. usePopoverDismiss would register a second layer
	// under it and fail isElementEligible, so an outside press is handled here.
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			const menu = document.querySelector<HTMLElement>('[data-testid="model-menu"]');
			const inside = e.target instanceof Element && (menu?.contains(e.target) || containerRef.current?.contains(e.target));
			if (!inside && (!menu || interactions.isElementEligible(menu))) close();
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [open, close, interactions]);

	const meta = effectiveProvider ? picker.providerMeta?.[effectiveProvider] : undefined;
	const effort = effectiveLevel && hasEffort(levels) ? EFFORT_LABEL[effectiveLevel] : undefined;
	const tooltip = [meta?.label ?? effectiveProvider, effectiveId, effort].filter(Boolean).join(" · ");

	return (
		<div
			ref={containerRef}
			className="relative ml-auto flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5"
			data-testid="model-control"
		>
			{isChatGPTProvider(effectiveProvider) && <ChatGPTSpeedIndicator modelId={effectiveId} onOpenMenu={close} otherMenuOpen={open} />}
			<Hint label={effectiveId ? tooltip : "Model selector"} action="open-model-picker" side="bottom">
				<button
					type="button"
					data-testid="stats-model"
					onClick={open ? close : openPicker}
					aria-expanded={open}
					className="flex h-7 max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border bg-card/85 px-2.5 shadow-lg backdrop-blur transition-colors hover:border-border hover:bg-muted"
				>
					{effectiveProvider && <ProviderIcon provider={effectiveProvider} badge={meta?.badge} badgeColor={meta?.badgeColor} size="sm" />}
					<span className="truncate text-card-foreground">{pillLabel(effectiveId, entry)}</span>
					{effort && (
						<span data-testid="stats-thinking" className="text-muted-foreground">
							{effort}
						</span>
					)}
				</button>
			</Hint>
			{open && (
				<PickerMenu anchorRef={containerRef} session={session} picker={picker} favorites={favorites} closeAfterNextSave={closeAfterNextSave} onClose={close} />
			)}
		</div>
	);
}

function pillLabel(id: string | undefined, entry: ModelCatalogEntry | undefined): string {
	if (!id) return "—";
	return entry ? shortModelLabel(id, entry.name) : prettyModel(id);
}

/** Run `action` on a window shortcut event while this control's input scope is active. */
function useShortcut(event: string, scopeRef: RefObject<HTMLElement | null>, action: () => void) {
	const interactions = useInteractionLayers();
	const latest = useRef(action);
	latest.current = action;
	useEffect(() => {
		const listener = () => {
			if (isInputShortcutScopeEligible(scopeRef.current, interactions)) latest.current();
		};
		window.addEventListener(event, listener);
		return () => window.removeEventListener(event, listener);
	}, [event, scopeRef, interactions]);
}

/** Provider tabs: every connected provider with a visible model, and always the active one. */
function railProviders(session: Session, visible: readonly ModelCatalogEntry[]): string[] {
	const withVisible = new Set(visible.map((m) => m.provider));
	const connected = (session.catalog?.providers ?? [])
		.filter((p) => p.id === session.effectiveProvider || (p.keyPresent && withVisible.has(p.id)))
		.map((p) => p.id);
	return [...new Set([...connected, ...withVisible])];
}

function searchModels(query: string, models: readonly ModelCatalogEntry[], labelOf: (provider: string) => string): ModelCatalogEntry[] {
	return models
		.flatMap((model) => {
			const score = fuzzyScore(query, model.name, model.id, model.provider, labelOf(model.provider));
			return score === null ? [] : [{ model, score }];
		})
		.sort((a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name))
		.map(({ model }) => model);
}

interface MenuState {
	tab: string;
	query: string;
	pane: "rail" | "models" | "thinking";
	/** Keyboard position in the model list. */
	walked: number | null;
	hovered: ModelCatalogEntry | null;
	/** Chosen and applied, its effort not chosen yet. */
	picked: ModelCatalogEntry | null;
	levelIndex: number;
}
const FRESH_LIST = { query: "", walked: null, hovered: null, picked: null } as const;

/** Everything that lives only while the picker is open; mounting resets it. */
function PickerMenu({ anchorRef, session, picker, favorites, closeAfterNextSave, onClose }: {
	anchorRef: RefObject<HTMLDivElement | null>;
	session: Session;
	picker: CatalogPickerPayload;
	favorites: ReturnType<typeof useFavorites>;
	closeAfterNextSave: RefObject<boolean>;
	onClose: () => void;
}) {
	const { catalog, effectiveId, effectiveProvider, storedLevel, entry, effectiveLevel, apply, applyLevel } = session;
	const { hiddenModels, modelOrder, providerMeta = {} } = picker;
	const settingsDialog = useSettingsDialog();
	const searchRef = useRef<HTMLInputElement>(null);

	const models = useMemo(() => catalog?.models ?? [], [catalog?.models]);
	const visible = useMemo(() => models.filter((m) => isModelVisible({ hiddenModels }, m.provider, m.id)), [models, hiddenModels]);
	const starred = useMemo(() => {
		const byKey = new Map(models.map((m) => [keyOf(m), m]));
		return favorites.favorites.flatMap((favorite) => byKey.get(keyOf(favorite)) ?? []);
	}, [models, favorites.favorites]);
	const providers = railProviders(session, visible);
	const tabs = [FAVORITES_TAB, ...providers];

	const [state, setState] = useState<MenuState>(() => {
		const active = providers.find((id) => id === effectiveProvider) ?? providers[0];
		return { ...FRESH_LIST, tab: starred.length > 0 || !active ? FAVORITES_TAB : active, pane: "models", levelIndex: 0 };
	});
	const { tab, pane, walked } = state;
	const patch = (next: Partial<MenuState>) => setState((current) => ({ ...current, ...next }));

	const query = state.query.trim();
	const listed = useMemo(() => {
		if (query) return searchModels(query, visible, (id) => providerMeta[id]?.label ?? "");
		if (tab === FAVORITES_TAB) return starred;
		return sortModelsByOrder(visible.filter((m) => m.provider === tab), modelOrder[tab]);
	}, [query, visible, providerMeta, tab, starred, modelOrder]);

	// The model in hand, whose levels the right pane shows.
	const walkedModel = walked === null ? undefined : listed[walked];
	const target = (pane === "thinking" && state.picked) || walkedModel || state.hovered || state.picked || entry || listed[0];
	const targetLevels = target?.supportedLevels ?? [];
	const targetIsCurrent = target !== undefined && target.id === effectiveId && target.provider === effectiveProvider;
	const targetLevel = targetIsCurrent ? effectiveLevel : target && populateLevel(storedLevel, targetLevels);

	useEffect(() => searchRef.current?.focus(), []);

	/** Apply a model. The picker stays open on its efforts unless there are none, or `closeAfter`. */
	const pickModel = (model: ModelCatalogEntry, { level = populateLevel(storedLevel, model.supportedLevels), closeAfter = !hasEffort(model.supportedLevels) }: PickOptions = {}) => {
		closeAfterNextSave.current = closeAfter;
		apply(model.provider, model.id, level);
		if (closeAfter) return;
		patch({ picked: model, hovered: null, pane: "thinking", levelIndex: Math.max(0, model.supportedLevels.indexOf(level)) });
		searchRef.current?.focus();
	};
	const pickLevel = (level: ThinkingLevel) => {
		if (!target) return;
		if (!targetIsCurrent) return pickModel(target, { level, closeAfter: true });
		closeAfterNextSave.current = true;
		applyLevel(level);
	};
	const openTab = (id: string) => {
		patch({ ...FRESH_LIST, tab: id, pane: "models" });
		searchRef.current?.focus();
	};
	const openSettings = () => {
		onClose();
		settingsDialog.open("keys");
	};

	// ⌘1–⌘9 jump to favorites; ⌘⇧↑ / ⌘⇧↓ switch provider tab.
	const onWindowKey = useRef<(e: KeyboardEvent) => void>(undefined);
	onWindowKey.current = (e) => {
		if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
		const favorite = !e.shiftKey && /^[1-9]$/.test(e.key) ? starred[Number(e.key) - 1] : undefined;
		const step = e.shiftKey ? arrowStep(e.key) : 0;
		const nextTab = step && tabs.length > 1 ? tabs.at((tabs.indexOf(tab) + step) % tabs.length) : undefined;
		if (!favorite && !nextTab) return;
		e.preventDefault();
		e.stopPropagation();
		if (favorite) pickModel(favorite, { closeAfter: true });
		else if (nextTab) patch({ ...FRESH_LIST, tab: nextTab, pane: "models" });
	};
	useEffect(() => {
		const listener = (e: KeyboardEvent) => onWindowKey.current?.(e);
		window.addEventListener("keydown", listener, true);
		return () => window.removeEventListener("keydown", listener, true);
	}, []);

	const walk = (step: number) => {
		switch (pane) {
			case "rail": {
				const next = tabs[clampIndex(Math.max(0, tabs.indexOf(tab)) + step, tabs.length)];
				if (next) patch({ ...FRESH_LIST, tab: next });
				return;
			}
			case "models":
				if (listed.length > 0) patch({ picked: null, walked: clampIndex((walked ?? (step > 0 ? -1 : listed.length)) + step, listed.length) });
				return;
			case "thinking":
				if (targetLevels.length > 0) patch({ levelIndex: clampIndex(state.levelIndex + step, targetLevels.length) });
		}
	};
	/** What ←, → or Enter does in the active pane; undefined leaves the key to the search field. */
	const paneAction = (key: string, input: HTMLInputElement): (() => void) | undefined => {
		switch (pane) {
			case "rail": {
				if (key !== "ArrowRight" && key !== "Enter") return undefined;
				const first = key === "Enter" ? 0 : (walked ?? 0);
				return () => patch({ pane: "models", ...(listed.length > 0 ? { walked: first } : {}) });
			}
			case "models": {
				if (key === "ArrowLeft" && input.selectionStart === 0 && input.selectionEnd === 0) return () => patch({ pane: "rail" });
				if (key === "ArrowRight" && targetLevels.length > 0 && input.selectionStart === input.value.length) {
					return () => patch({ pane: "thinking", levelIndex: Math.max(0, targetLevels.findIndex((level) => level === targetLevel)) });
				}
				const chosen = key === "Enter" ? listed[walked ?? 0] : undefined;
				return chosen && (() => pickModel(chosen));
			}
			case "thinking": {
				if (key === "ArrowLeft") return () => patch({ pane: "models" });
				const chosen = key === "Enter" ? targetLevels[state.levelIndex] : undefined;
				return chosen && (() => pickLevel(chosen));
			}
		}
	};
	const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
		if (isComposing(e)) return;
		const step = arrowStep(e.key);
		const action = step ? () => walk(step) : paneAction(e.key, e.currentTarget);
		if (!action) return;
		e.preventDefault();
		e.stopPropagation();
		action();
	};

	const error = session.error ?? favorites.error;
	return (
		<MenuShell
			anchorRef={anchorRef}
			testid="model-menu"
			onClose={() => {
				onClose();
				return "closed";
			}}
			preferredSide="up"
			menuClass="flex w-[34rem] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border bg-card text-xs shadow-xl"
		>
			{error && (
				<div role="alert" className="border-b border-border/60 px-3 py-1.5 text-destructive">
					{error}
				</div>
			)}
			<div className="flex flex-col sm:min-h-[16rem] sm:max-h-[22rem] sm:flex-row">
				<ProviderRail
					providers={providers}
					providerMeta={providerMeta}
					selected={query ? undefined : tab}
					focused={pane === "rail"}
					onSelect={openTab}
					onOpenSettings={openSettings}
				/>
				<div className="flex min-w-0 flex-1 flex-col border-b border-border/70 sm:border-r sm:border-b-0">
					<div className="px-3 pt-2.5 pb-1.5">
						<div className="flex items-center gap-2 border-b border-border pb-1.5 focus-within:border-primary">
							<SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
							<input
								ref={searchRef}
								data-testid="model-search"
								value={state.query}
								onChange={(e) => patch({ query: e.target.value, walked: null, picked: null, pane: "models" })}
								onKeyDown={onKeyDown}
								placeholder="Search models..."
								className="w-full min-w-0 bg-transparent font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/70"
							/>
						</div>
					</div>
					{listed.length > 0 ? (
						<ModelList
							models={listed}
							providerMeta={providerMeta}
							favorites={favorites}
							current={effectiveId && effectiveProvider ? keyOf({ provider: effectiveProvider, id: effectiveId }) : undefined}
							walked={pane === "models" ? walked : null}
							numbered={!query && tab === FAVORITES_TAB}
							onHover={(hovered) => pane !== "thinking" && patch({ hovered })}
							onPick={pickModel}
						/>
					) : (
						<EmptyList reason={emptyReason(catalog?.models.length, query, tab)} onOpenSettings={openSettings} />
					)}
				</div>
				<EffortPane
					loading={!catalog}
					target={target}
					activeLevel={targetLevel}
					applied={targetIsCurrent}
					walked={pane === "thinking" ? state.levelIndex : undefined}
					onPick={pickLevel}
				/>
			</div>
		</MenuShell>
	);
}

/** -1 for ↑, 1 for ↓, 0 for any other key. */
function arrowStep(key: string): number {
	return key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0;
}

function ProviderRail({ providers, providerMeta, selected, focused, onSelect, onOpenSettings }: {
	providers: readonly string[];
	providerMeta: NonNullable<CatalogPickerPayload["providerMeta"]>;
	selected: string | undefined;
	focused: boolean;
	onSelect: (tab: string) => void;
	onOpenSettings: () => void;
}) {
	const tabProps = (id: string) => ({
		type: "button" as const,
		role: "tab",
		"aria-selected": selected === id,
		onClick: () => onSelect(id),
		className: `relative flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted ${
			selected !== id
				? "text-muted-foreground hover:text-foreground"
				: focused
					? "bg-accent/60 text-foreground ring-1 ring-inset ring-border"
					: "bg-muted/70 text-foreground"
		}`,
	});
	const marker = <span aria-hidden="true" className="hidden sm:block absolute -right-[5px] top-1.5 bottom-1.5 w-[2.5px] rounded-full bg-primary" />;
	return (
		<div
			role="tablist"
			aria-label="Model providers"
			data-testid="picker-provider-rail"
			data-focused-pane={focused || undefined}
			className={`flex shrink-0 flex-row items-center gap-1 border-b border-border/70 px-2 py-1.5 sm:w-11 sm:flex-col sm:border-r sm:border-b-0 sm:px-0 sm:py-2 ${focused ? "bg-muted/30" : ""}`}
		>
			<button {...tabProps(FAVORITES_TAB)} data-testid="picker-tab-favorites" title="Favorites">
				<StarIcon className={`size-4 ${selected === FAVORITES_TAB ? "fill-current" : ""}`} />
				{selected === FAVORITES_TAB && marker}
			</button>
			<div className="hidden sm:block my-0.5 h-px w-6 bg-border/60" />
			<div className="flex flex-1 flex-row items-center gap-1 overflow-x-auto sm:flex-col sm:overflow-y-auto sm:overflow-x-hidden sm:px-1">
				{providers.map((id) => (
					<button key={id} {...tabProps(id)} data-testid={`picker-tab-${id}`} title={providerMeta[id]?.label ?? id}>
						<ProviderIcon provider={id} badge={providerMeta[id]?.badge} badgeColor={providerMeta[id]?.badgeColor} size="md" />
						{selected === id && marker}
					</button>
				))}
			</div>
			<button
				type="button"
				data-testid="picker-open-settings"
				title="Manage providers, accounts & visible models in Settings"
				onClick={onOpenSettings}
				className="ml-auto flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:mt-1 sm:ml-0"
			>
				<Settings2Icon className="size-3.5" />
			</button>
		</div>
	);
}

type EmptyReason = { kind: "loading" } | { kind: "no-models" } | { kind: "no-match"; query: string } | { kind: "no-favorites" } | { kind: "all-hidden" };

function emptyReason(modelCount: number | undefined, query: string, tab: string): EmptyReason {
	if (modelCount === undefined) return { kind: "loading" };
	if (modelCount === 0) return { kind: "no-models" };
	if (query) return { kind: "no-match", query };
	return tab === FAVORITES_TAB ? { kind: "no-favorites" } : { kind: "all-hidden" };
}

function emptyText(reason: EmptyReason): string {
	switch (reason.kind) {
		case "loading":
			return "Loading models…";
		case "no-models":
			return "No models available.";
		case "no-match":
			return `No visible models match “${reason.query}”.`;
		case "no-favorites":
			return "No favorites yet";
		case "all-hidden":
			return "All models for this account are hidden.";
	}
}

function EmptyList({ reason, onOpenSettings }: { reason: EmptyReason; onOpenSettings: () => void }) {
	if (reason.kind === "loading") return <div className="px-3 py-6 text-center text-muted-foreground">{emptyText(reason)}</div>;
	const unconfigured = reason.kind === "no-models";
	return (
		<div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-6 text-center text-muted-foreground">
			<span>{emptyText(reason)}</span>
			{reason.kind === "no-favorites" && (
				<span className="text-[11px] text-muted-foreground/80">Pick a provider on the left and star models to pin them here.</span>
			)}
			<button type="button" onClick={onOpenSettings} className={`text-foreground underline underline-offset-2 hover:text-primary ${unconfigured ? "" : "text-[11px]"}`}>
				{unconfigured ? "Configure providers in Settings →" : "Manage models in Settings →"}
			</button>
		</div>
	);
}

function ModelList({ models, providerMeta, favorites, current, walked, numbered, onHover, onPick }: {
	models: readonly ModelCatalogEntry[];
	providerMeta: NonNullable<CatalogPickerPayload["providerMeta"]>;
	favorites: ReturnType<typeof useFavorites>;
	current: string | undefined;
	walked: number | null;
	/** Show the ⌘1–⌘9 jump keys. */
	numbered: boolean;
	onHover: (model: ModelCatalogEntry) => void;
	onPick: (model: ModelCatalogEntry) => void;
}) {
	const listRef = useRef<HTMLUListElement>(null);
	useEffect(() => {
		if (walked !== null) listRef.current?.querySelector(`[data-idx="${walked}"]`)?.scrollIntoView({ block: "nearest" });
	}, [walked]);
	return (
		<ul ref={listRef} data-testid="model-list" className="flex max-h-56 flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 pb-2 sm:max-h-none">
			{models.map((model, index) => {
				const isCurrent = keyOf(model) === current;
				const meta = providerMeta[model.provider];
				const shortcut = numbered && index < 9;
				return (
					<li key={keyOf(model)} className="group flex items-center">
						<div
							role="option"
							aria-selected={isCurrent}
							data-idx={index}
							data-testid={`model-option-${testIdOf(model)}`}
							onMouseEnter={() => onHover(model)}
							onClick={() => onPick(model)}
							className={`${ROW} w-full cursor-pointer ${index === walked ? WALKED : isCurrent ? "bg-muted/60" : ""}`}
						>
							<ProviderIcon provider={model.provider} badge={meta?.badge} badgeColor={meta?.badgeColor} size="sm" />
							<span className="min-w-0 flex-1 truncate text-card-foreground" title={`${meta?.label ?? model.provider} · ${model.id}`}>
								{model.name}
							</span>
							{isCurrent && <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
							{shortcut && (
								<kbd className="shrink-0 rounded border border-border/80 bg-muted/60 px-1 py-0.5 font-mono text-[10px] leading-none text-muted-foreground group-hover:hidden">
									⌘{index + 1}
								</kbd>
							)}
							<FavoriteToggle model={model} favorites={favorites} hiddenUntilHover={shortcut} />
						</div>
					</li>
				);
			})}
		</ul>
	);
}

function FavoriteToggle({ model, favorites, hiddenUntilHover }: { model: ModelCatalogEntry; favorites: ReturnType<typeof useFavorites>; hiddenUntilHover: boolean }) {
	const starred = isModelFavorited(favorites, model.provider, model.id);
	const label = starred ? "Remove from favorites" : "Add to favorites";
	const tone = starred ? "inline-flex text-amber-400" : "inline-flex text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100";
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			data-testid={`favorite-toggle-${testIdOf(model)}`}
			onClick={(e) => {
				e.stopPropagation();
				favorites.toggle(model);
			}}
			className={`shrink-0 rounded p-0.5 transition-opacity hover:bg-background/60 ${hiddenUntilHover ? "hidden group-hover:inline-flex text-amber-400" : tone}`}
		>
			<StarIcon className={`size-3.5 ${starred ? "fill-current" : ""}`} />
		</button>
	);
}

function EffortPane({ loading, target, activeLevel, applied, walked, onPick }: {
	loading: boolean;
	target: ModelCatalogEntry | undefined;
	activeLevel: ThinkingLevel | undefined;
	/** The model in hand is the one in use, not a preview. */
	applied: boolean;
	/** Keyboard position while this pane has focus. */
	walked: number | undefined;
	onPick: (level: ThinkingLevel) => void;
}) {
	const levels = target?.supportedLevels ?? [];
	const defaultLevel = defaultOrderLevel(levels);
	const placeholder = loading ? "Loading…" : target ? "No thinking levels" : "Pick a model";
	return (
		<div data-focused-pane={walked !== undefined || undefined} className={`flex shrink-0 flex-col sm:w-48 ${walked === undefined ? "" : "bg-muted/20"}`}>
			<div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2.5">
				<span className="text-muted-foreground">Thinking Level</span>
				{target && (
					<span className="truncate text-[11px] text-muted-foreground/80" title={target.name}>
						{shortModelLabel(target.id, target.name)}
					</span>
				)}
			</div>
			<div data-testid="thinking-menu" className="flex flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
				{loading || levels.length === 0 ? (
					<div className="px-2 py-3 text-center text-muted-foreground">{placeholder}</div>
				) : (
					levels.map((level, index) => (
						<button
							key={level}
							type="button"
							data-testid={`thinking-option-${level}`}
							onClick={() => onPick(level)}
							className={`${ROW} justify-between text-card-foreground ${index === walked ? WALKED : level === activeLevel ? "bg-muted/60" : ""}`}
						>
							<span className="flex min-w-0 items-center gap-1.5">
								<span>{EFFORT_LABEL[level]}</span>
								{level === defaultLevel && (
									<span data-testid={`thinking-default-${level}`} className="text-[10px] text-muted-foreground/80">
										Default
									</span>
								)}
							</span>
							{level === activeLevel && (
								<CheckIcon aria-hidden="true" className={`size-3.5 shrink-0 ${applied ? "text-foreground" : "text-muted-foreground/60"}`} />
							)}
						</button>
					))
				)}
			</div>
		</div>
	);
}
