"use client";

import { useLayoutEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { finishDictation } from "@/components/dictation";
import { PluginQuestionDock } from "@/components/plugin-question-dock";
import { PluginProblemDock, type PluginProblemDockProps } from "@/components/plugin-problem-dock";
import { PracticeDock } from "@/components/practice-dock";
import { QuestionDock } from "@/components/question-dock";
import type { QuestionLayout } from "@/components/question-layout";
import type { QueuedSteerLine } from "@/components/queued-steers";
import type { PrepareBuiltinSubmission, PreparePluginQuestionSubmission, PrepareThinkingSubmission } from "@/components/plugin-submission-adapters";
import type { NativeQuestionViewState, SessionInputViewReader, SessionViewTargets, ViewReaderRef } from "@/components/session-view-readers";
import type { PluginQuestionDraft } from "@/components/session-core";
import { assertNever, isOneOf, pluginQuestionOccurrenceKey, QUESTION_TOOLS } from "@/src/core";
import type { ChatInput, pendingQuestionOf, Phase3, PluginQuestionSnapshot, PluginSessionViewInput, PluginSubmissionOccurrence, QuestionAnswerData, QuestionData, QuestionFormDraft } from "@/src/core";

type Pending = NonNullable<ReturnType<typeof pendingQuestionOf>>;
type PluginPractice = Omit<PluginProblemDockProps, "expanded" | "onExpand">;
type Practice = { toolCallId: string; input: unknown };

export interface DockOverlayProps {
	viewReader?: SessionInputViewReader;
	viewTargets?: SessionViewTargets;
	unavailableOccurrence?: PluginSubmissionOccurrence;
	pending: ReturnType<typeof pendingQuestionOf>;
	onPrepareBuiltin: PrepareBuiltinSubmission;
	onBuiltinPendingInput: (question: QuestionData) => boolean;
	onPrepareThinking: PrepareThinkingSubmission;
	pendingThinkingInput: boolean;
	onPreparePluginQuestion: PreparePluginQuestionSubmission;
	/** A submission is being prepared (plugin interceptors): submits wait. */
	preparing: boolean;
	/** The preparation failure line, shown at the top of the shell. */
	preparationStatus: React.ReactNode;
	/** A pending plugin-posed question owns the band instead of `pending`. */
	pluginQuestion?: PluginQuestionSnapshot;
	pluginDraft?: PluginQuestionDraft;
	pluginAvailable: boolean;
	pluginReady: boolean;
	onPluginMicAvailable(available: boolean): void;
	onPluginSend(input: ChatInput): Promise<boolean>;
	onPluginDismiss(): Promise<void>;
	/** A plugin question whose renderer or record can't be read: the band
	 *  says so and offers the dismissal. */
	unreadablePlugin: boolean;
	reconciliation: "ready" | "syncing" | "failed";
	onRetrySync(): void;
	initialQuestionDraft?: QuestionFormDraft;
	onSaveQuestionDraft: (draft: QuestionFormDraft) => void;
	/** The dock's current unsubmitted working, for the side thread. */
	workingRef?: { current: string };
	/** Compaction running for this chat: the docks' submit affordance gate
	 *  (the server's registry is the real one). */
	compactionRunning: boolean;
	/** The active practice problem {toolCallId, input}: owns the dock like a
	 *  pending question (the composer is replaced); null in teaching sessions. */
	practice: { toolCallId: string; input: unknown } | null;
	/** The active problem is plugin-posed: its own dock replaces the practice dock. */
	pluginPractice?: Omit<PluginProblemDockProps, "expanded" | "onExpand">;
	/** The chat (plugin docks mount their renderers against it). */
	chatId: string;
	/** The practice dock's send lane. */
	onSubmitThinking: (text: string) => void;
	/** Teach-phase check: keeps the optional reading-notes field. */
	teachingCheck: boolean;
	/** The check arrives collapsed behind the reveal button (Settings → Reveal questions). */
	requiresReveal: boolean;
	showReadingThinking: boolean;
	/** The reading-thinking draft, owned by Chat so the submit and dismissal
	 *  seams (outside this overlay) can merge it. */
	readingThinking: string;
	readingThinkingRevision: number;
	onReadingThinking: (v: string) => void;
	/** Session phase at the pending question — scales the thinking field. */
	phase: Phase3;
	composer: React.ReactNode;
	onSubmitAnswer: (output: QuestionAnswerData) => void;
	/** The stats row beneath the composer/question shell (Chat's StatsBar):
	 *  placed here, outside the morphing shell; its behavior is its own. */
	footer: React.ReactNode;
	/** Reports the dock's settled height (block + gradient); Chat's
	 *  dockReserve feeds the transcript's spacer from it. */
	onReserve: (h: number) => void;
	/** The block's current height (no gradient), shrinks included: the pin drawer stops above it. */
	onBlockHeight?: (h: number) => void;
	/** The progress card's make-room padding (lessonTrackerRoom's `dock`):
	 *  centres the dock on the narrowed column while the card shows on a wide
	 *  session area; "" otherwise. */
	room: string;
	/** The plan marginalia's content (the bare diagram) — rendered only
	 *  while a question owns the band. Null until a plan exists. */
	plan?: React.ReactNode;
	/** Esc in a pending question's field stops dictation (the strip is the
	 *  stats bar's; the stop belongs to the page-owned hook, threaded down). */
	dictationCancel?: () => void;
	/** The queued-steer indicator's lines, already filtered by
	 *  visibleQueuedSteers (only undrained steers). */
	queuedSteers: QueuedSteerLine[];
	/** The setup CTA (or plan-accept bar) shown above the composer. */
	setupCta?: React.ReactNode;
	/** Chat's layered Esc: holds the collapse while an opened teach check is
	 *  showing, so Esc steps it back to its bar before the dismiss confirm. */
	checkEscRef?: React.RefObject<(() => void) | null>;
}

/** The one thing the dock shows. A question carries `questionId`, the key of
 *  its reveal and arrival state. */
export type DockInput =
	| { kind: "plugin-question"; questionId: string; snapshot: PluginQuestionSnapshot; draft: PluginQuestionDraft }
	| { kind: "unreadable-question"; questionId: string; occurrence: PluginSubmissionOccurrence | undefined }
	| { kind: "question"; questionId: string; pending: Pending }
	| { kind: "plugin-problem"; problem: PluginPractice }
	| { kind: "practice"; practice: Practice }
	| { kind: "composer" };

/** Plugin questions come before built-in ones, and questions before problems. */
export function dockInputOf(dock: Pick<DockOverlayProps, "pluginQuestion" | "pluginDraft" | "unreadablePlugin" | "unavailableOccurrence" | "pending" | "practice" | "pluginPractice">): DockInput {
	const { pluginQuestion: snapshot, pluginDraft: draft, pending, practice, pluginPractice: problem } = dock;
	if (snapshot && draft) return { kind: "plugin-question", questionId: pluginQuestionOccurrenceKey(snapshot.occurrence), snapshot, draft };
	if (dock.unreadablePlugin) return { kind: "unreadable-question", questionId: "unreadable-plugin-question", occurrence: dock.unavailableOccurrence };
	if (pending) return { kind: "question", questionId: pending.key, pending };
	if (problem) return { kind: "plugin-problem", problem };
	return practice ? { kind: "practice", practice } : { kind: "composer" };
}

/** The shell's variant key: a change remounts the content and morphs the height. */
export function dockMode(input: DockInput): string {
	switch (input.kind) {
		case "plugin-question": return `plugin-question:${input.questionId}`;
		case "unreadable-question": return input.questionId;
		case "question": return `question:${input.questionId}`;
		case "plugin-problem": return `practice:${input.problem.snapshot.problemId}`;
		case "practice": return `practice:${input.practice.toolCallId}`;
		case "composer": return "chat";
		default: return assertNever(input);
	}
}

interface DockReaders {
	native: ViewReaderRef<NativeQuestionViewState>;
	practice: ViewReaderRef<string>;
	custom: ViewReaderRef<{ available: boolean }>;
}

/** Plain objects, not useRef: each carries a `changed` hook as well, and a
 *  dev-mode ref object is sealed. */
export function useDockReaders(viewReader: SessionInputViewReader | undefined): DockReaders {
	const [readers] = useState<DockReaders>(() => ({ native: { current: null }, practice: { current: null }, custom: { current: null } }));
	readers.native.changed = readers.practice.changed = readers.custom.changed = viewReader?.changed;
	return readers;
}

interface ViewState {
	viewTargets: SessionViewTargets;
	input: DockInput;
	readers: DockReaders;
	expanded: boolean;
	revealed: boolean;
	readingThinking: string;
}

function readQuestion({ messageId, contentIndex, toolCallId, tool: toolName }: Pending, { viewTargets, readers, expanded, revealed, readingThinking }: ViewState): PluginSessionViewInput {
	const mounted = readers.native.current?.();
	const target = mounted?.question.id === toolCallId ? viewTargets.answer(mounted.question) : undefined;
	return target && mounted
		? { ...target, expanded, revealed, available: true, draft: { ...mounted.draft, readingThinking } }
		: { type: "unavailable", occurrence: { messageId, contentIndex, toolCallId, toolName }, expanded, revealed };
}

function readDockView(state: ViewState): PluginSessionViewInput {
	const { viewTargets, input, readers, expanded, revealed } = state;
	const available = () => readers.custom.current?.().available ?? false;
	switch (input.kind) {
		case "plugin-question":
			if (!viewTargets.pluginQuestion) break;
			return { ...viewTargets.pluginQuestion, input: input.snapshot.input, expanded, revealed, available: available(), draft: input.draft };
		case "unreadable-question":
			return { type: "unavailable", ...(input.occurrence ? { occurrence: input.occurrence } : {}), expanded, revealed };
		case "question":
			return readQuestion(input.pending, state);
		case "plugin-problem":
			if (!viewTargets.pluginProblem) break;
			return { ...viewTargets.pluginProblem, input: input.problem.snapshot.input, expanded, available: available(), draft: input.problem.draft };
		case "practice":
			if (!viewTargets.thinking) break;
			return { ...viewTargets.thinking, expanded, draft: { thinking: readers.practice.current?.() ?? "" } };
		case "composer":
			break;
		default:
			return assertNever(input);
	}
	return viewTargets.text;
}

/** What the mounted input holds right now, read at click time by plugin
 *  actions (never a second state model). */
export function useDockViewReader({ viewReader, viewTargets, ...state }: Omit<ViewState, "viewTargets"> & { viewReader: SessionInputViewReader | undefined; viewTargets: SessionViewTargets | undefined }): void {
	useLayoutEffect(() => {
		if (!viewReader || !viewTargets) return;
		const read = () => readDockView({ viewTargets, ...state });
		viewReader.current = read;
		return () => { if (viewReader.current === read) viewReader.current = null; };
	});
}

function UnreadableQuestion({ dock }: { dock: DockOverlayProps }) {
	return (
		<div className="px-4 py-3">
			{dock.reconciliation === "syncing" && <p role="status" className="text-sm text-muted-foreground">Preparing question…</p>}
			{dock.reconciliation === "ready" && <><p role="status" className="text-sm text-muted-foreground">Question unavailable</p><Button type="button" variant="ghost" disabled={!dock.pluginReady} onClick={() => { void finishDictation().then(dock.onPluginDismiss); }}>Dismiss question</Button></>}
		</div>
	);
}

/** The shell's content: the input that owns the dock. */
export function DockInputView({ input, dock, readers, expanded, revealPending, hydrated, readingRef, readingUploading, layoutRequest, onLayout, onReveal, onExpand }: {
	input: DockInput;
	dock: DockOverlayProps;
	readers: DockReaders;
	expanded: boolean;
	revealPending: boolean;
	hydrated: boolean;
	readingRef: React.RefObject<HTMLDivElement | null>;
	readingUploading: boolean;
	layoutRequest: React.ComponentProps<typeof QuestionDock>["layoutRequest"];
	onLayout: (layout: QuestionLayout | null) => void;
	/** Opens a question and accepts its reveal invitation. */
	onReveal: () => void;
	/** Opens a practice problem. */
	onExpand: () => void;
}) {
	switch (input.kind) {
		case "plugin-question":
			return <PluginQuestionDock viewReader={readers.custom} snapshot={input.snapshot} chatId={dock.chatId} draft={input.draft} expanded={expanded} reveal={revealPending} onExpand={onReveal} ready={dock.pluginReady} available={dock.pluginAvailable} reconciliation={dock.reconciliation} readingRef={readingRef} onMicAvailable={dock.onPluginMicAvailable} send={dock.onPluginSend} dismiss={dock.onPluginDismiss} prepareSubmission={dock.onPreparePluginQuestion} />;
		case "unreadable-question":
			return <UnreadableQuestion dock={dock} />;
		case "question": {
			const { tool } = input.pending;
			if (!isOneOf(QUESTION_TOOLS, tool)) return null; // pendingQuestionOf only returns these
			return (
				<QuestionDock
					viewReader={readers.native}
					toolName={tool}
					toolCallId={input.pending.toolCallId}
					input={input.pending.input as never}
					expanded={expanded}
					reveal={revealPending}
					phase={dock.phase}
					onExpand={onReveal}
					onSubmit={dock.onSubmitAnswer}
					onPrepareSubmission={dock.onPrepareBuiltin}
					hasPendingInput={dock.onBuiltinPendingInput}
					preparing={dock.preparing}
					initialDraft={dock.initialQuestionDraft}
					onSaveDraft={dock.onSaveQuestionDraft}
					workingRef={dock.workingRef}
					onEscape={dock.dictationCancel}
					dictationClaim={!revealPending || !dock.showReadingThinking}
					attachmentsUploading={readingUploading}
					compactionRunning={dock.compactionRunning}
					layoutRequest={layoutRequest}
					onLayout={onLayout}
				/>
			);
		}
		case "plugin-problem":
			return <PluginProblemDock {...input.problem} viewReader={readers.custom} expanded={expanded} onExpand={onExpand} />;
		case "practice": {
			const { toolCallId } = input.practice;
			return (
				<PracticeDock
					key={hydrated ? toolCallId : `${toolCallId}:server`}
					viewReader={readers.practice}
					problemCallId={toolCallId}
					input={input.practice.input as { statement: string }}
					expanded={expanded}
					onExpand={onExpand}
					onSubmit={dock.onSubmitThinking}
					onPrepareSubmission={dock.onPrepareThinking}
					hasPendingInput={dock.pendingThinkingInput}
					preparing={dock.preparing}
					onEscape={dock.dictationCancel}
					compactionRunning={dock.compactionRunning}
				/>
			);
		}
		case "composer":
			return dock.composer;
		default:
			return assertNever(input);
	}
}
