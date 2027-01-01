"use client";

import { useEffect, useId, useRef, useState } from "react";
import { registerFileDrop, focusFileDrop } from "@/components/global-file-drop";
import type { ClipboardEvent } from "react";
import { directoryReferencePath, filePathLabel, isDirectoryReference, uploadedImageReferences } from "@/src/core";

/** One quoted path per line keeps spaces and unusual filenames unambiguous. */
export function appendFilePaths(draft: string, paths: string[]): string {
	if (!paths.length) return draft;
	return `${draft}${draft && !draft.endsWith("\n") ? "\n" : ""}${paths.map((p) => JSON.stringify(p)).join("\n")}`;
}

/** Clipboard screenshots are memory-backed Files, even in Electron. */
export async function resolveFilePaths(files: File[], native?: (file: File) => string, upload = uploadFile): Promise<string[]> {
	const paths: string[] = [];
	for (const file of files) {
		let path = "";
		try {
			path = native?.(file) || "";
		} catch {
			/* No native path: upload the bytes. */
		}
		paths.push(path || (await upload(file)));
	}
	return [...new Set(paths)];
}

/** How long adding a file may take: 20 s plus 1 s per MB. A paste from an
 *  iPad's Universal Clipboard can stall while the bytes transfer, and a
 *  stalled upload would otherwise hold every later paste in the queue. */
export function uploadTimeoutMs(bytes: number): number {
	return 20_000 + Math.ceil(bytes / 1_048_576) * 1_000;
}

export async function uploadFile(file: File, send: typeof fetch = fetch, timeoutMs = uploadTimeoutMs(file.size)): Promise<string> {
	if (file.size > 50 * 1024 * 1024) throw new Error(`${file.name} exceeds the 50 MiB limit.`);
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		const response = await send(`/api/files?name=${encodeURIComponent(file.name)}`, { method: "POST", body: file, signal });
		const result = await response.json();
		if (!response.ok || typeof result.path !== "string") throw new Error(result.error || "Upload failed.");
		return result.path;
	} catch (error) {
		if (signal.aborted) throw new Error(`${file.name || "The pasted file"} took too long to add, so it was cancelled. Try again.`, { cause: error });
		// fetch rejects with a TypeError ("Failed to fetch") when the server can't be reached.
		if (error instanceof TypeError) throw new Error("Couldn't upload — check your connection.", { cause: error });
		throw error;
	}
}

export interface FilePreview {
	path: string;
	name: string;
	url: string;
	image: boolean;
}

/** Attachment lines (appendFilePaths) whose chips were lost to a reload or a
 *  chat switch: rebuild the chips from the draft. Uploaded images preview
 *  from the server; folders stay text, as they were. */
export function restoredPreviews(draft: string, known: readonly FilePreview[]): FilePreview[] {
	const restored: FilePreview[] = [];
	for (const line of draft.split("\n")) {
		if (!line.startsWith('"') || !line.endsWith('"')) continue;
		let path: unknown;
		try {
			path = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof path !== "string" || !/^(\/|[A-Za-z]:\\)/.test(path) || isDirectoryReference(path)) continue;
		if ([...known, ...restored].some((item) => item.path === path)) continue;
		const image = uploadedImageReferences(line)[0];
		restored.push({ path, name: filePathLabel(path), url: image?.url ?? path, image: !!image });
	}
	return restored;
}

/** A folder is attached by its path, so the host must share this computer's
 *  disk: a local desktop window, or a shared host on loopback. Files keep
 *  uploading to a shared host either way. */
function folderPathsReachHost(): boolean {
	return !window.lh?.remoteServer || !!window.lh?.hostOnThisComputer;
}

export interface FileDropOptions {
	onUploadingChange?: (busy: boolean) => void;
	hideImagePaths?: boolean;
	imagesOnly?: boolean;
	uploadAll?: boolean;
	priority?: number;
	label?: string;
	activate?: () => void;
	onUploaded?: (path: string) => Promise<void>;
	/** Where a dropped or picked folder goes instead of the draft (project
	 *  Files links it live). Folders still need the local desktop app. */
	onFolder?: (path: string) => Promise<void>;
}
export function useFileDrop(value: string, onChange: (value: string) => void, options: FileDropOptions = {}) {
	const { onUploadingChange, hideImagePaths = false, imagesOnly = false, uploadAll = false } = options;
	const id = useId();
	const [error, setError] = useState("");
	const [uploading, setUploading] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const [previews, setPreviews] = useState<FilePreview[]>([]);
	const resources = useRef<string[]>([]);
	const pending = useRef(0);
	const queue = useRef(Promise.resolve());
	const mounted = useRef(true);
	const latest = useRef({ value, onChange });
	useEffect(() => {
		latest.current = { value, onChange };
	}, [value, onChange]);
	useEffect(() => {
		const removed = previews.filter((item) => !value.includes(JSON.stringify(item.path)));
		if (!removed.length) return;
		const urls = new Set(removed.map((item) => item.url));
		urls.forEach((url) => URL.revokeObjectURL(url));
		resources.current = resources.current.filter((url) => !urls.has(url));
		setPreviews((items) => items.filter((item) => !urls.has(item.url)));
	}, [value, previews]);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			resources.current.forEach((url) => URL.revokeObjectURL(url));
			onUploadingChange?.(false);
		};
	}, [onUploadingChange]);
	const addFiles = (files: File[], directories?: ReadonlySet<File>) => {
		if (!files.length) return Promise.resolve();
		pending.current++;
		setUploading(true);
		onUploadingChange?.(true);
		queue.current = queue.current.then(async () => {
			if (!mounted.current) return;
			setError("");
			try {
				for (const file of files) {
					if (directories?.has(file)) {
						// A folder attaches by its own path with a trailing separator
						// (upstream 0.5.0); its bytes are never read or uploaded.
						if (imagesOnly || (uploadAll && !options.onFolder)) throw new Error("Folders can't be added here. Add the files inside it instead.");
						const native = folderPathsReachHost() ? window.lh?.getPathForFile : undefined;
						let folder = "";
						try { folder = native?.(file) || ""; } catch { /* no local path */ }
						if (!folder) throw new Error("Folders can only be attached in the desktop app on this computer.");
						if (!mounted.current) return;
						if (options.onFolder) {
							await options.onFolder(folder);
							continue;
						}
						const path = directoryReferencePath(folder);
						const next = appendFilePaths(latest.current.value, [path]);
						latest.current.onChange(next);
						latest.current.value = next;
						continue;
					}
					if (imagesOnly && !/^image\/(png|jpeg|gif|webp)$/.test(file.type))
						throw new Error("The side tutor supports PNG, JPEG, WebP and GIF images.");
					// Disk-backed images also use the upload store so every chat can attach their bytes.
					const image = /^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type);
					const [path] = await resolveFilePaths(
						[file],
						image || uploadAll || window.lh?.remoteServer ? undefined : window.lh?.getPathForFile,
					);
					if (!path) throw new Error("File could not be added.");
					if (!mounted.current) return;
					await options.onUploaded?.(path);
					const next = appendFilePaths(latest.current.value, [path]);
					latest.current.onChange(next);
					latest.current.value = next;
					const url = URL.createObjectURL(file);
					resources.current.push(url);
					setPreviews((items) => [...items, { path, name: file.name, url, image }]);
				}
			} catch (error) {
				if (mounted.current) setError(error instanceof Error ? error.message : "Files could not be added.");
			} finally {
				pending.current--;
				if (mounted.current && !pending.current) {
					setUploading(false);
					onUploadingChange?.(false);
				}
			}
		});
		return queue.current;
	};
	const registered = useRef({ addFiles, options });
	registered.current = { addFiles, options };
	useEffect(
		() =>
			registerFileDrop({
				id,
				label: () => registered.current.options.label || "the message",
				priority: () => registered.current.options.priority ?? 10,
				element: () => document.querySelector(`[data-file-drop-id=${JSON.stringify(id)}]`),
				activate: () => registered.current.options.activate?.(),
				canReveal: () => !!registered.current.options.activate,
				add: (files, directories) => registered.current.addFiles(files, directories),
			}),
		[id],
	);
	const shown = [...previews, ...restoredPreviews(value, previews)];
	const removePath = (draft: string, path: string) =>
		draft.replaceAll(`\n${JSON.stringify(path)}`, "").replaceAll(JSON.stringify(path), "");
	const visibleText = (draft: string) => (hideImagePaths ? shown.reduce((text, item) => removePath(text, item.path), draft) : draft);
	return {
		text: visibleText(value),
		currentText: () => visibleText(latest.current.value),
		changeText(text: string) {
			const paths = hideImagePaths
				? shown.filter((item) => latest.current.value.includes(JSON.stringify(item.path))).map((item) => item.path)
				: [];
			const next = appendFilePaths(text, [...new Set(paths)]);
			latest.current.value = next;
			latest.current.onChange(next);
		},
		error,
		uploading,
		isUploading: () => pending.current > 0,
		previews: shown.filter((item) => value.includes(JSON.stringify(item.path))),
		remove(path: string) {
			const next = removePath(latest.current.value, path);
			latest.current.value = next;
			latest.current.onChange(next);
		},
		inputRef,
		addFiles,
		/** The desktop folder picker applies (local desktop app, a field that takes paths). */
		canAddFolder: () =>
			!imagesOnly && (!uploadAll || !!options.onFolder) && folderPathsReachHost() && !!window.lh?.chooseAttachmentFolder,
		/** Attach a picked folder like a dropped one: its path, never its contents. */
		async addFolder() {
			setError("");
			try {
				const folder = await window.lh?.chooseAttachmentFolder?.();
				if (!folder || !mounted.current) return;
				if (options.onFolder) {
					await options.onFolder(folder);
					return;
				}
				const next = appendFilePaths(latest.current.value, [directoryReferencePath(folder)]);
				latest.current.onChange(next);
				latest.current.value = next;
			} catch (error) {
				if (mounted.current) setError(error instanceof Error ? error.message : "The folder could not be added.");
			}
		},
		handlers: {
			"data-file-drop-id": id,
			onFocusCapture() {
				focusFileDrop(id);
			},
			onPaste(e: ClipboardEvent<HTMLElement>) {
				const files = Array.from(e.clipboardData.files);
				if (!files.length)
					for (const item of Array.from(e.clipboardData.items)) {
						const file = item.kind === "file" ? item.getAsFile() : null;
						if (file) files.push(file);
					}
				if (!files.length) return;
				e.preventDefault();
				e.stopPropagation();
				void addFiles(files);
			},
		},
	};
}
