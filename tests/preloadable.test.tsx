/** Code-split surfaces: same markup once loaded, no blank frame once warmed, providers stay mounted. */
import React, { act, Component, type ReactNode } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
import assert from "node:assert/strict";
import { assertSameNode } from "./helpers/same-node.ts";
import { afterEach, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window, document: dom.document, Node: dom.window.Node, CustomEvent: dom.window.CustomEvent,
	// The settings dialog is a HostDialog: its focus scope and scroll lock need these.
	Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, Event: dom.window.Event,
	MutationObserver: dom.window.MutationObserver, NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
});
// linkedom has no layout.
Object.assign(dom.window, { getComputedStyle: (element: HTMLElement) => ({
	display: element.style.display || "block", visibility: element.style.visibility || "visible",
	paddingLeft: "0px", paddingRight: "0px", marginLeft: "0px", marginRight: "0px", borderLeftWidth: "0px", borderRightWidth: "0px",
	getPropertyValue: () => "",
}) });
const { preloadable } = await import("../components/preloadable.tsx");
const { ChainTableOverlay } = await import("../components/chain-table-lazy.tsx");
const { SetupDialog } = await import("../components/setup-dialog-lazy.tsx");
const { SettingsDialogProvider, useSettingsDialog } = await import("../components/settings/settings-dialog.tsx");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");

const roots: Root[] = [];
const originalFetch = globalThis.fetch;
async function mount(element: React.ReactElement) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host, { onCaughtError() {} });
	roots.push(root);
	await act(async () => root.render(<InteractionLayersProvider>{element}</InteractionLayersProvider>));
	return { host, root };
}
afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	document.body.innerHTML = "";
	delete window.lh;
	globalThis.fetch = originalFetch;
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

const Card = ({ label }: { label: string }) => <p data-testid="card">{label}</p>;

describe("preloadable", () => {
	it("renders nothing until the chunk arrives, then the component", async () => {
		const chunk = deferred<typeof Card>();
		const Lazy = preloadable(() => chunk.promise);
		const { host } = await mount(<Lazy label="ready" />);
		assert.equal(host.innerHTML, "");
		await act(async () => chunk.resolve(Card));
		assert.equal(host.innerHTML, renderToStaticMarkup(<Card label="ready" />));
	});

	it("once preloaded renders on the first frame, including server markup", async () => {
		const Lazy = preloadable(async () => Card);
		await Lazy.preload();
		assert.equal(renderToStaticMarkup(<Lazy label="warm" />), renderToStaticMarkup(<Card label="warm" />));
	});

	it("a failed load reaches the error boundary and a later mount retries", async () => {
		let attempts = 0;
		const Lazy = preloadable(async () => {
			if (++attempts === 1) throw new Error("Loading chunk failed");
			return Card;
		});
		class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
			override state = { failed: false };
			static getDerivedStateFromError() { return { failed: true }; }
			override render() { return this.state.failed ? "failed" : this.props.children; }
		}
		const first = await mount(<Boundary><Lazy label="x" /></Boundary>);
		assert.equal(first.host.textContent, "failed");
		const second = await mount(<Lazy label="retried" />);
		assert.equal(second.host.textContent, "retried");
		assert.equal(attempts, 2);
	});
});

describe("split dialogs and overlays", () => {
	it("the setup dialog wrapper renders nothing while closed", async () => {
		const { host } = await mount(<SetupDialog open={false} onClose={() => {}} onDone={() => {}} />);
		assert.equal(host.innerHTML, "");
	});

	it("the chain table mounts on first open and keeps its state after closing", async () => {
		globalThis.fetch = (async () => Response.json({ sources: [], organization: { folders: [] } })) as typeof fetch;
		const props = { nodes: [], chains: [], sessions: {}, fileSources: {}, onClose: () => {} };
		const view = (open: boolean) => (
			<ServerEventsProvider connect={() => ({ close() {}, onOpen() {}, onEvent() {} })}>
				<ChainTableOverlay open={open} {...props} />
			</ServerEventsProvider>
		);
		const overlay = () => document.querySelector('[data-testid="chain-table-overlay"]');
		const { host, root } = await mount(view(false));
		assert.equal(host.innerHTML, "");
		await act(async () => root.render(<InteractionLayersProvider>{view(true)}</InteractionLayersProvider>));
		await act(async () => {});
		assert.ok(overlay());
		const sortName = () => host.querySelector<HTMLElement>('[data-testid="sort-name"]')!;
		assert.equal(sortName().getAttribute("aria-sort"), "ascending");
		await act(async () => sortName().click());
		assert.equal(sortName().getAttribute("aria-sort"), "descending");
		await act(async () => root.render(<InteractionLayersProvider>{view(false)}</InteractionLayersProvider>));
		assertSameNode(overlay(), null);
		await act(async () => root.render(<InteractionLayersProvider>{view(true)}</InteractionLayersProvider>));
		assert.ok(overlay(), "a reopen renders on the first frame");
		assert.equal(sortName().getAttribute("aria-sort"), "descending", "the table's state survives closing");
	});

	it("settings: providers and their subscriptions stay mounted while the body is split out", async () => {
		globalThis.fetch = (async () => Response.json({ settings: { version: 1 } })) as typeof fetch;
		let subscriptions = 0;
		let opener: ((section?: string) => void) | undefined;
		window.lh = {
			expandWindow() {},
			chatgpt: { status: async () => null, onChange: () => { subscriptions++; return () => {}; } },
		} as unknown as typeof window.lh;
		function Opener() {
			opener = useSettingsDialog().open;
			return <span>app</span>;
		}
		const { host } = await mount(<SettingsDialogProvider><Opener /></SettingsDialogProvider>);
		assert.equal(host.textContent, "app");
		assert.equal(subscriptions, 1, "the ChatGPT connection subscribes while the dialog is closed");
		assertSameNode(document.querySelector('[data-testid="settings-dialog"]'), null);
		await act(async () => opener!("keyboard"));
		await act(async () => {});
		assert.ok(document.querySelector('[data-testid="settings-dialog"]'));
		assert.equal(document.querySelector('[data-testid="settings-nav-keyboard"]')!.getAttribute("aria-current"), "true");
		assert.equal(subscriptions, 1, "opening never remounts the providers");
	});
});
