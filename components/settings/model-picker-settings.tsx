"use client";
/**
 * Fork-owned Settings → Providers sections for the T3 Code-style model picker:
 * provider accounts, then which models the picker shows and in what order.
 */
import { useState } from "react";
import { errorMessage, readCatalogPicker, type ModelPickerApiResponse } from "@/src/core";
import { useModelCatalog } from "@/components/model-catalog";
import { useModelPickerAdmin } from "@/components/use-model-picker-config";
import { ModelVisibilityGroup } from "./model-visibility";
import { ProviderAccountsGroup } from "./provider-accounts";

/** One settings write at a time: its key while it runs, and the last failure. */
export interface PendingAction {
	busyKey: string | null;
	error: string | null;
	clearError: () => void;
	run: (key: string, work: () => Promise<unknown>) => Promise<void>;
}

export function ModelPickerSettingsSection() {
	const { data: admin, refresh } = useModelPickerAdmin();
	return admin ? <LoadedSection admin={admin} refreshAdmin={refresh} /> : null;
}

function LoadedSection({ admin, refreshAdmin }: { admin: ModelPickerApiResponse; refreshAdmin: () => void }) {
	const { catalog, refresh: refreshCatalog } = useModelCatalog();
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const providerMeta = readCatalogPicker(catalog)?.providerMeta ?? {};

	const pending: PendingAction = {
		busyKey,
		error,
		clearError: () => setError(null),
		run: async (key, work) => {
			setBusyKey(key);
			setError(null);
			try {
				await work();
				refreshCatalog();
			} catch (err) {
				setError(errorMessage(err));
			} finally {
				setBusyKey(null);
			}
		},
	};

	return (
		<>
			<ProviderAccountsGroup admin={admin} catalog={catalog} providerMeta={providerMeta} pending={pending} />
			<ModelVisibilityGroup
				config={admin.config}
				models={catalog?.models ?? []}
				providerMeta={providerMeta}
				pending={pending}
				refreshAdmin={refreshAdmin}
			/>
		</>
	);
}
