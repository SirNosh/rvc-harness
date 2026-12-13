// Per-episode JSONL logs, written synchronously so a crash or kill never loses earlier lines.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface Log {
	/** Appends `{t, ev, ...data}` to `<dir>/harness.jsonl`. */
	write(ev: string, data?: Record<string, unknown>): void;
	/** Appends one raw provider payload to `<dir>/payloads.jsonl` (kept apart: payloads repeat the whole history). */
	payload(data: Record<string, unknown>): void;
}

export function openLog(dir: string): Log {
	mkdirSync(dir, { recursive: true });
	const main = join(dir, "harness.jsonl");
	const payloads = join(dir, "payloads.jsonl");
	const line = (data: Record<string, unknown>) => `${JSON.stringify({ t: new Date().toISOString(), ...data })}\n`;
	return {
		write: (ev, data = {}) => appendFileSync(main, line({ ev, ...data })),
		payload: (data) => appendFileSync(payloads, line(data)),
	};
}
