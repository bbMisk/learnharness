import { NAME_MAX_CHARS, recordOr } from "@/src/core";
import { checkProjectFolder, projectStore, projectView, setChatOrganization, stores, uploadStore } from "@/src/server";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const project = await projectView((await params).id);
	return project ? Response.json(project) : refuse("Project not found.", 404);
}

const refuse = (error: string, status = 400) => Response.json({ error }, { status });
const EDITED_TEXT = ["name", "instructions"] as const;

/** PUT's body: each text edit comes with the text it replaces. */
interface ProjectEdit {
	name?: string;
	instructions?: string;
	expected: { name?: unknown; instructions?: unknown };
	addFileIds?: string[];
	removeFileIds?: string[];
	addFolders?: string[];
	removeFolders?: string[];
}

const textUpTo = (value: unknown, max: number) => value === undefined || (typeof value === "string" && value.length <= max);
const isObject = (value: unknown) => typeof value === "object" && value !== null;
const textList = (value: unknown) => value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

/** The edit, or the sentence that refuses it. */
function parseProjectEdit(body: unknown, id: string): ProjectEdit | string {
	const edit = recordOr(body);
	const { name, expected = {} } = edit;
	if (typeof name === "string" && name.length > NAME_MAX_CHARS) return `Project names can be at most ${NAME_MAX_CHARS} characters.`;
	const named = name === undefined || (typeof name === "string" && !!name.trim());
	const lists = [edit.addFileIds, edit.removeFileIds, edit.addFolders, edit.removeFolders];
	if (![body, expected].every(isObject) || !named || !textUpTo(edit.instructions, 32000) || !lists.every(textList)) return "Invalid project settings.";
	if (EDITED_TEXT.some((field) => edit[field] !== undefined && typeof recordOr(expected)[field] !== "string"))
		return "Reload this project before saving. Keep a copy of your edits.";
	if (typeof name === "string" && projectStore.nameTaken(name, id)) return "A project with that name already exists.";
	if (edit.fileIds !== undefined || edit.folders !== undefined) return "Reload the project before removing files.";
	return { ...edit, expected: recordOr(expected) };
}

/** The project's folders after the edit, or why one cannot be added. */
function editedFolders(current: readonly string[], { addFolders = [], removeFolders = [] }: ProjectEdit): string[] | { error: string } {
	const folders = current.filter((folder) => !removeFolders.includes(folder));
	for (const folder of addFolders) {
		const checked = checkProjectFolder(folder, folders);
		if ("error" in checked) return { error: checked.error };
		folders.push(checked.path);
	}
	return folders;
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!projectStore.get(id)) return refuse("Project not found.", 404);
	const edit = parseProjectEdit(await request.json().catch(() => null), id);
	if (typeof edit === "string") return refuse(edit);
	const { name, instructions, expected, addFileIds = [], removeFileIds = [] } = edit;
	try {
		await Promise.all(addFileIds.map((file) => uploadStore.read(file)));
		// No await between comparison and write: edits and file deltas use the current host record.
		const current = projectStore.get(id)!;
		const folders = editedFolders(current.folders ?? [], edit);
		if ("error" in folders) return refuse(folders.error);
		const conflicts = EDITED_TEXT.filter((field) => edit[field] !== undefined && current[field] !== expected[field] && current[field] !== edit[field]);
		if (conflicts.length)
			return Response.json(
				{ error: "This project changed on another Mac. Your edits are still here.", conflicts, project: await projectView(id) },
				{ status: 409 },
			);
		projectStore.update(id, {
			...(name !== undefined ? { name } : {}),
			...(instructions !== undefined ? { instructions } : {}),
			...(edit.addFileIds || edit.removeFileIds ? { fileIds: [...current.fileIds.filter((file) => !removeFileIds.includes(file)), ...addFileIds] } : {}),
			...(edit.addFolders || edit.removeFolders ? { folders } : {}),
		});
		return Response.json(await projectView(id));
	} catch (error) {
		return refuse(error instanceof Error ? error.message : "Could not save project.");
	}
}

/** Delete a project. Its chats (archived ones too) move to the unassigned
 *  list first, so a failure part-way never hides a chat; its files stay in
 *  the upload library. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!projectStore.get(id)) return refuse("Project not found.", 404);
	for (const chat of stores.chatStore.listChats()) if (chat.projectId === id) setChatOrganization(chat.id, { projectId: null });
	projectStore.remove(id);
	return Response.json({ ok: true });
}
