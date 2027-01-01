/** The narrowing helpers every boundary parser shares. Browser-safe. */

/** A JSON object: neither null nor an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` as a JSON object, or an empty one. */
export function recordOr(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

/** Membership in a literal tuple, narrowing to its union. */
export function isOneOf<const T extends readonly string[]>(options: T, value: unknown): value is T[number] {
	return typeof value === "string" && options.includes(value);
}

/** A thrown value's readable text. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Compile-time proof that a discriminated union is fully handled. */
export function assertNever(value: never): never {
	throw new Error(`Unhandled case: ${JSON.stringify(value)}`);
}
