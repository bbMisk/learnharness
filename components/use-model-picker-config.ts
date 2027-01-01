"use client";
/**
 * Fork-owned client store & mutations for /api/model-picker.
 * Used by Settings → Providers (full status + unified account CRUD) and by the
 * T3-style model picker (optimistic favorite toggles).
 */
import { useCallback, useEffect, useState } from "react";
import { isRecord, recordOr, type AccountAction, type ModelPickerApiResponse, type ModelPickerConfig } from "@/src/core";
import { notifySettingsSaved, onSettingsSaved } from "@/components/settings-signal";

let apiCache: ModelPickerApiResponse | undefined;
let apiInflight: Promise<ModelPickerApiResponse | undefined> | undefined;
let apiGeneration = 0;
let stopSignals: (() => void) | undefined;
const listeners = new Set<() => void>();

function publish(): void {
	for (const fn of listeners) fn();
}

function isPickerApiResponse(value: unknown): value is ModelPickerApiResponse {
	return isRecord(value) && isRecord(value.config) && Array.isArray(value.accounts);
}

function fetchSnapshot(force = false): Promise<ModelPickerApiResponse | undefined> {
	if (force) {
		apiGeneration++;
		apiInflight = undefined;
	}
	if (apiInflight) return apiInflight;
	const gen = apiGeneration;
	apiInflight = fetch("/api/model-picker", { cache: "no-store" })
		.then(async (res) => {
			if (!res.ok) return undefined;
			const data: unknown = await res.json().catch(() => undefined);
			if (!isPickerApiResponse(data)) return undefined;
			if (gen === apiGeneration) {
				apiCache = data;
				publish();
			}
			return data;
		})
		.catch(() => undefined)
		.finally(() => {
			if (gen === apiGeneration) apiInflight = undefined;
		});
	return apiInflight;
}

async function mutate(method: "PUT" | "POST", body: object, failure: string): Promise<void> {
	const res = await fetch("/api/model-picker", {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data: unknown = await res.json().catch(() => undefined);
	if (!res.ok || !isPickerApiResponse(data)) {
		const error = recordOr(data).error;
		throw new Error(typeof error === "string" ? error : `${failure} (${res.status})`);
	}
	apiGeneration++;
	apiCache = data;
	publish();
}

export async function saveModelPickerPreferences(
	patch: Partial<Pick<ModelPickerConfig, "favorites" | "hiddenModels" | "modelOrder">>,
): Promise<void> {
	await mutate("PUT", patch, "Failed to save model picker preferences");
	notifySettingsSaved("models");
}

export async function runModelPickerAccountAction(action: AccountAction): Promise<void> {
	await mutate("POST", action, "Account action failed");
	notifySettingsSaved("keys");
}

/** Full /api/model-picker state hook for Settings → Providers. */
export function useModelPickerAdmin() {
	const [data, setData] = useState<ModelPickerApiResponse | undefined>(() => apiCache);
	useEffect(() => {
		const first = listeners.size === 0;
		const read = () => setData(apiCache);
		listeners.add(read);
		if (first) {
			stopSignals = onSettingsSaved((section) => {
				if (section === "keys" || section === "claudeCode" || section === "models") {
					void fetchSnapshot(true);
				}
			});
			void fetchSnapshot(true);
		} else {
			void fetchSnapshot();
		}
		read();
		return () => {
			listeners.delete(read);
			if (listeners.size === 0) {
				stopSignals?.();
				stopSignals = undefined;
			}
		};
	}, []);
	const refresh = useCallback(() => {
		void fetchSnapshot(true);
	}, []);
	return { data, refresh };
}
