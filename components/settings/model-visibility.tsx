"use client";
/** Settings → Providers → Model picker: favorites order, and per provider which models show and in what order. */
import { useState, type DragEvent } from "react";
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, GripVerticalIcon, RefreshCwIcon, SearchIcon, StarIcon } from "lucide-react";
import {
	ANTIGRAVITY_PROVIDER,
	accountIdOf,
	fuzzyScore,
	isModelFavorited,
	isModelHidden,
	sortModelsByOrder,
	toggleFavorite,
	type CatalogProviderDisplayMeta,
	type ModelCatalogEntry,
	type ModelPickerConfig,
} from "@/src/core";
import { refreshRemoteModelCatalog } from "@/components/model-catalog";
import { ProviderIcon } from "@/components/provider-icon";
import { runModelPickerAccountAction, saveModelPickerPreferences } from "@/components/use-model-picker-config";
import { SettingsGroup } from "./controls";
import type { PendingAction } from "./model-picker-settings";

const ROW = "flex items-center gap-2 rounded-sm px-1.5 py-1 hover:bg-muted/50";
const MOVE = "rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30";
const testIdOf = (id: string) => id.replace(/[^a-z0-9-]/gi, "_");

type Move = (from: number, to: number) => void;

/** `items` with one entry moved to another index. */
function moved<T>(items: readonly T[], from: number, to: number): T[] {
	const rest = items.toSpliced(from, 1);
	return rest.toSpliced(to, 0, ...items.slice(from, from + 1));
}

/** `map` with `key` set, or dropped when it has nothing to say. */
function withEntry(map: Record<string, string[]>, key: string, ids: string[]): Record<string, string[]> {
	const { [key]: _previous, ...rest } = map;
	return ids.length > 0 ? { ...rest, [key]: ids } : rest;
}

/** Drag-to-reorder props for one list's rows; a row from another list never drops here. */
function useDragRows(onMove: Move) {
	const [dragged, setDragged] = useState<number | null>(null);
	return (index: number) => ({
		draggable: true,
		onDragStart: () => setDragged(index),
		onDragEnd: () => setDragged(null),
		onDragOver: (e: DragEvent) => {
			if (dragged !== null) e.preventDefault();
		},
		onDrop: () => {
			setDragged(null);
			if (dragged !== null && dragged !== index) onMove(dragged, index);
		},
	});
}

function MoveButtons({ index, count, name, testidSuffix, disabled, onMove }: {
	index: number;
	count: number;
	name: string;
	testidSuffix?: string;
	disabled: boolean;
	onMove: Move;
}) {
	return (
		<div className="flex shrink-0 items-center">
			{([["up", -1, ArrowUpIcon], ["down", 1, ArrowDownIcon]] as const).map(([direction, step, Icon]) => (
				<button
					key={direction}
					type="button"
					aria-label={`Move ${name} ${direction}`}
					data-testid={testidSuffix ? `visibility-${direction}-${testidSuffix}` : undefined}
					disabled={disabled || index + step < 0 || index + step >= count}
					onClick={() => onMove(index, index + step)}
					className={MOVE}
				>
					<Icon className="size-3" />
				</button>
			))}
		</div>
	);
}

export function ModelVisibilityGroup({ config, models, providerMeta, pending, refreshAdmin }: {
	config: ModelPickerConfig;
	models: readonly ModelCatalogEntry[];
	providerMeta: Record<string, CatalogProviderDisplayMeta>;
	pending: PendingAction;
	refreshAdmin: () => void;
}) {
	// Held here, not in the drawers: a connection change empties the catalog for a moment.
	const [drawers, setDrawers] = useState<Record<string, DrawerState>>({});
	const labelOf = (id: string) => providerMeta[id]?.label ?? id;
	const providers = [...Map.groupBy(models, (model) => model.provider)].sort(([a], [b]) => labelOf(a).localeCompare(labelOf(b)));
	return (
		<SettingsGroup label="Model picker" testid="fork-model-picker-visibility">
			<p className="text-xs leading-relaxed text-muted-foreground">
				Choose which models appear in the chat picker, drag to reorder them, and pin favorites for quick switching. Newly released models appear
				automatically unless hidden.
			</p>
			<FavoritesList config={config} models={models} providerMeta={providerMeta} pending={pending} />
			{providers.length === 0 ? (
				<p className="text-xs text-muted-foreground">Connect a provider above to manage its models.</p>
			) : (
				<div className="flex flex-col gap-2" data-testid="provider-visibility-list">
					{providers.map(([id, providerModels]) => (
						<ProviderDrawer
							key={id}
							id={id}
							label={labelOf(id)}
							meta={providerMeta[id]}
							models={providerModels}
							config={config}
							pending={pending}
							refreshAdmin={refreshAdmin}
							state={drawers[id] ?? { expanded: false, query: "" }}
							onChange={(state) => setDrawers((current) => ({ ...current, [id]: state }))}
						/>
					))}
				</div>
			)}
		</SettingsGroup>
	);
}

function FavoritesList({ config, models, providerMeta, pending }: {
	config: ModelPickerConfig;
	models: readonly ModelCatalogEntry[];
	providerMeta: Record<string, CatalogProviderDisplayMeta>;
	pending: PendingAction;
}) {
	const { favorites } = config;
	const move: Move = (from, to) => void pending.run("fav-order", () => saveModelPickerPreferences({ favorites: moved(favorites, from, to) }));
	const dragRow = useDragRows(move);
	if (favorites.length === 0) return null;
	return (
		<div className="rounded-md border border-border/70 p-2.5" data-testid="settings-favorites-list">
			<div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
				<span>Favorites ({favorites.length})</span>
				<span>Drag or use arrows to reorder ⌘1–⌘9</span>
			</div>
			<ul className="flex flex-col gap-1">
				{favorites.map(({ provider, id }, index) => (
					<li key={`${provider}:${id}`} {...dragRow(index)} className={`${ROW} text-xs`}>
						<GripVerticalIcon className="size-3.5 shrink-0 cursor-grab text-muted-foreground/70" aria-hidden="true" />
						<ProviderIcon provider={provider} badge={providerMeta[provider]?.badge} badgeColor={providerMeta[provider]?.badgeColor} size="sm" />
						<span className="min-w-0 flex-1 truncate text-foreground">
							{models.find((m) => m.provider === provider && m.id === id)?.name ?? id}
						</span>
						{index < 9 && (
							<kbd className="rounded border border-border/70 bg-muted/50 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">⌘{index + 1}</kbd>
						)}
						<MoveButtons index={index} count={favorites.length} name="favorite" disabled={pending.busyKey !== null} onMove={move} />
						<button
							type="button"
							aria-label="Remove from favorites"
							onClick={() =>
								void pending.run(`fav:${provider}:${id}`, () => saveModelPickerPreferences({ favorites: toggleFavorite(favorites, provider, id) }))
							}
							className="rounded p-0.5 text-amber-400 hover:bg-muted"
						>
							<StarIcon className="size-3.5 fill-current" />
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}

interface DrawerState {
	expanded: boolean;
	query: string;
}

interface DrawerProps {
	id: string;
	label: string;
	meta: CatalogProviderDisplayMeta | undefined;
	models: readonly ModelCatalogEntry[];
	config: ModelPickerConfig;
	pending: PendingAction;
	refreshAdmin: () => void;
	state: DrawerState;
	onChange: (state: DrawerState) => void;
}

function ProviderDrawer(props: DrawerProps) {
	const { id, label, meta, config, pending, refreshAdmin, state, onChange } = props;
	const testId = testIdOf(id);
	const ordered = sortModelsByOrder(props.models, config.modelOrder[id]);
	const visibleCount = ordered.filter((m) => !isModelHidden(config, id, m.id)).length;
	const Chevron = state.expanded ? ChevronDownIcon : ChevronRightIcon;

	const refreshModels = () =>
		pending.run(`refresh:${id}`, async () => {
			const accountId = accountIdOf(ANTIGRAVITY_PROVIDER, id);
			if (accountId) return runModelPickerAccountAction({ action: "checkAntigravityAccount", id: accountId });
			await refreshRemoteModelCatalog();
			refreshAdmin();
		});

	return (
		<div data-testid={`visibility-provider-${testId}`} className="rounded-md border border-border/70">
			<div className="flex items-center justify-between gap-2 px-2.5 py-2">
				<button
					type="button"
					aria-expanded={state.expanded}
					data-testid={`visibility-toggle-${testId}`}
					onClick={() => onChange({ ...state, expanded: !state.expanded })}
					className="flex min-w-0 flex-1 items-center gap-2 text-left"
				>
					<Chevron className="size-3.5 shrink-0 text-muted-foreground" />
					<ProviderIcon provider={id} badge={meta?.badge} badgeColor={meta?.badgeColor} size="sm" />
					<span className="truncate font-prose text-(length:--lh-prose-size) text-foreground">{label}</span>
					<span className="shrink-0 text-[11px] text-muted-foreground">
						{visibleCount}/{ordered.length} shown
					</span>
				</button>
				<button
					type="button"
					title="Refresh models"
					aria-label={`Refresh ${label} models`}
					data-testid={`visibility-refresh-${testId}`}
					disabled={pending.busyKey !== null}
					onClick={() => void refreshModels()}
					className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
				>
					<RefreshCwIcon className={`size-3.5 ${pending.busyKey === `refresh:${id}` ? "animate-spin" : ""}`} />
				</button>
			</div>
			{state.expanded && <DrawerBody {...props} ordered={ordered} allVisible={visibleCount === ordered.length} />}
		</div>
	);
}

function DrawerBody({ id, config, pending, state, onChange, ordered, allVisible }: DrawerProps & { ordered: readonly ModelCatalogEntry[]; allVisible: boolean }) {
	const testId = testIdOf(id);
	const busy = pending.busyKey !== null;
	const query = state.query.trim();
	const shown = query ? ordered.filter((m) => fuzzyScore(query, m.name, m.id) !== null) : ordered;

	const saveHidden = (key: string, ids: string[]) =>
		void pending.run(key, () => saveModelPickerPreferences({ hiddenModels: withEntry(config.hiddenModels, id, ids) }));
	const saveOrder = (ids: string[]) =>
		void pending.run(`order:${id}`, () => saveModelPickerPreferences({ modelOrder: withEntry(config.modelOrder, id, ids) }));
	const move: Move = (from, to) => saveOrder(moved(ordered, from, to).map((m) => m.id));
	const dragRow = useDragRows(move);

	return (
		<div className="border-t border-border/60 p-2.5 text-xs">
			<div className="mb-2 flex flex-wrap items-center gap-2">
				<div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1">
					<SearchIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
					<input
						type="text"
						value={state.query}
						onChange={(e) => onChange({ ...state, query: e.target.value })}
						placeholder="Search models…"
						data-testid={`visibility-search-${testId}`}
						className="w-full min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/60"
					/>
				</div>
				<label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-foreground">
					<input
						type="checkbox"
						checked={allVisible}
						data-testid={`visibility-all-${testId}`}
						disabled={busy}
						onChange={() => saveHidden(`vis-all:${id}`, allVisible ? ordered.map((m) => m.id) : [])}
					/>
					All
				</label>
				{config.modelOrder[id] && (
					<button
						type="button"
						disabled={busy}
						onClick={() => saveOrder([])}
						className="text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
					>
						Reset order
					</button>
				)}
			</div>
			<ul className="flex max-h-60 flex-col gap-0.5 overflow-y-auto pr-1">
				{shown.map((model, index) => (
					<li key={model.id} {...(query ? {} : dragRow(index))} className={ROW}>
						{!query && <GripVerticalIcon className="size-3.5 shrink-0 cursor-grab text-muted-foreground/60" aria-hidden="true" />}
						<ModelRow provider={id} model={model} config={config} pending={pending} saveHidden={saveHidden} />
						{!query && (
							<MoveButtons
								index={index}
								count={ordered.length}
								name={model.name}
								testidSuffix={`${testId}-${testIdOf(model.id)}`}
								disabled={busy}
								onMove={move}
							/>
						)}
						<FavoriteStar provider={id} model={model} config={config} pending={pending} />
					</li>
				))}
			</ul>
		</div>
	);
}

interface ModelCell {
	provider: string;
	model: ModelCatalogEntry;
	config: ModelPickerConfig;
	pending: PendingAction;
}

function ModelRow({ provider, model, config, pending, saveHidden }: ModelCell & { saveHidden: (key: string, ids: string[]) => void }) {
	const visible = !isModelHidden(config, provider, model.id);
	const hidden = config.hiddenModels[provider] ?? [];
	return (
		<>
			<input
				type="checkbox"
				checked={visible}
				aria-label={`Show ${model.name}`}
				data-testid={`visibility-check-${testIdOf(provider)}-${testIdOf(model.id)}`}
				disabled={pending.busyKey !== null}
				onChange={() => saveHidden(`vis:${provider}:${model.id}`, visible ? [...hidden, model.id] : hidden.filter((id) => id !== model.id))}
			/>
			<span className={`min-w-0 flex-1 truncate ${visible ? "text-foreground" : "text-muted-foreground line-through"}`} title={model.id}>
				{model.name}
			</span>
		</>
	);
}

function FavoriteStar({ provider, model, config, pending }: ModelCell) {
	const favorite = isModelFavorited(config, provider, model.id);
	return (
		<button
			type="button"
			aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
			data-testid={`visibility-star-${testIdOf(provider)}-${testIdOf(model.id)}`}
			disabled={pending.busyKey !== null}
			onClick={() =>
				void pending.run(`fav:${provider}:${model.id}`, () =>
					saveModelPickerPreferences({ favorites: toggleFavorite(config.favorites, provider, model.id) }),
				)
			}
			className={`rounded p-0.5 hover:bg-muted ${favorite ? "text-amber-400" : "text-muted-foreground/70 hover:text-foreground"}`}
		>
			<StarIcon className={`size-3.5 ${favorite ? "fill-current" : ""}`} />
		</button>
	);
}
