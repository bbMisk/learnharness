import { ConnectionSettings } from "./connection-settings";
import { SettingsRow, SettingsSection, ThinSelect, Toggle } from "./controls";
import { SessionModeChips } from "./session-mode-chips";
import { UpdateSettings } from "./update-settings.tsx";
import { isOneOf, REVEAL_QUESTIONS, type GeneralSettings } from "@/src/core";

type SwitchKey = { [K in keyof GeneralSettings]-?: Required<GeneralSettings>[K] extends boolean ? K : never }[keyof GeneralSettings];
interface Switch {
	key: SwitchKey;
	/** What an absent setting means. */
	fallback: boolean;
	testid: string;
	label: string;
	hint: string;
}

const LESSON_SWITCHES: readonly Switch[] = [
	{ key: "showReadingThinking", fallback: false, testid: "row-reading-thinking", label: "Thinking while reading", hint: "Show a notes field while reading a lesson." },
	{ key: "keepThinkingFocus", fallback: true, testid: "row-keep-thinking-focus", label: "Keep cursor in Your thinking", hint: "During a question, typing, pasting and dictation stay in Your thinking." },
	{ key: "cramShortProbe", fallback: true, testid: "row-cram-short-probe", label: "Short probe in cram mode", hint: "Before a cram lesson, ask one quick question per big topic. Off keeps the full probe." },
	{ key: "sharedHandoffPrefix", fallback: false, testid: "row-shared-handoff-prefix", label: "Reuse the probe's cache when teaching", hint: "Experiment: the teacher picks up the probe's cached prompt, so a lesson reads fewer new tokens. Models that can't do this are unchanged." },
];
const LESSON_TIME: Switch = { key: "showLessonTime", fallback: false, testid: "row-show-lesson-time", label: "Show time spent on lessons", hint: "Show focused lesson time in the sidebar. Time pauses after two minutes without input. Older estimates are marked with ~." };

export function GeneralSection({ general, saving, onChange, onAutoUpdateChange }: {
	general: GeneralSettings;
	saving: boolean;
	onChange: (next: GeneralSettings) => void;
	onAutoUpdateChange: (on: boolean) => void;
}) {
	const row = ({ key, fallback, testid, label, hint }: Switch) => (
		<SettingsRow key={key} label={label} hint={hint} testid={testid}>
			<Toggle checked={general[key] ?? fallback} label={label.toLowerCase()} disabled={saving} onChange={(on) => onChange({ [key]: on })} />
		</SettingsRow>
	);
	return (
		<SettingsSection title="General" testid="section-general">
			<ConnectionSettings />
			<UpdateSettings autoUpdate={general.autoUpdate ?? true} onAutoUpdateChange={onAutoUpdateChange} />
			{LESSON_SWITCHES.map(row)}
			<SettingsRow label="Reveal questions" hint="A check waits behind Check your understanding until you press Enter or click." testid="row-reveal-questions">
				<ThinSelect
					ariaLabel="Reveal questions"
					value={general.revealQuestions ?? "cram"}
					disabled={saving}
					onChange={(value) => { if (isOneOf(REVEAL_QUESTIONS, value)) onChange({ revealQuestions: value }); }}
				>
					<option value="cram">In cram mode</option>
					<option value="always">Always</option>
					<option value="never">Never</option>
				</ThinSelect>
			</SettingsRow>
			<SettingsRow label="Chat modes" hint="Hide the modes you don't use. At least one stays." testid="row-session-modes">
				<SessionModeChips hidden={general.hiddenModes ?? []} disabled={saving} onChange={(hiddenModes) => onChange({ hiddenModes })} />
			</SettingsRow>
			{row(LESSON_TIME)}
			<SettingsRow label="Learning history" hint="Export questions, responses and timestamps for future review." testid="row-learning-history">
				<a href="/api/learning-history?download=1" download className="font-ui text-xs text-foreground underline underline-offset-4">
					Export JSON
				</a>
			</SettingsRow>
		</SettingsSection>
	);
}
