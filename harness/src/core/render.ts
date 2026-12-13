// The one serializer for everything the harness renders for the model: call lines, E's trace, C/D pause items,
// the T_CAP cut, and the fixed protocol messages. (F's masking placeholders are the sources' own, in src/ext/dtc.ts.)
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

/** Compact JSON, keys in the value's own order. */
export function json(value: unknown): string {
	return JSON.stringify(value) ?? "null";
}

/** A tool result's text blocks joined with "\n", as pi codemode's textOf. Images are left out. */
export function resultText(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((c) => c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

/** Cuts any single observation longer than tCap characters and marks the cut; a null tCap cuts nothing. */
export function cap(text: string, tCap: number | null): string {
	if (tCap === null || text.length <= tCap) return text;
	return `${text.slice(0, tCap)}\n…[truncated: ${text.length} characters in total, first ${tCap} shown]`;
}

/** One tool call on one line, cut at tCap: `bash({"command":"node test.js"}) -> <text>` or `-> error: <text>`. */
export function callLine(name: string, args: unknown, text: string, isError: boolean, tCap: number | null): string {
	return cap(`${name}(${json(args)}) -> ${isError ? "error: " : ""}${text}`, tCap);
}

/** E: the trace appended after a script; `lines` are callLine()s in call order. */
export function traceText(lines: string[]): string {
	if (lines.length === 0) return "Tool calls (0): none";
	return [`Tool calls (${lines.length}):`, ...lines.map((l, i) => `${i + 1}. ${l}`)].join("\n");
}

/** C/D: the pause item for call `i` of the current block; `noun` is the variant's word for it. */
export function pauseText(i: number, line: string, noun: "cell" | "script"): string {
	return `Paused after tool call ${i} of this ${noun}.\n${line}`;
}

/** C/D: a finished block's last tool call, shown with its end: a block pauses only before a further call. */
export function lastCallText(i: number, line: string, noun: "cell" | "script"): string {
	return `Last tool call (${i} of this ${noun}).\n${line}`;
}

export const MULTI_CALL_TEXT = "error: not executed. Each reply may contain at most one tool call.";

/** The last line of every configuration's addendum, and `submit`'s texts (coding and LOCA). */
export const SUBMIT_LINE = "When the task is done, call `submit`; it ends the episode.";
export const SUBMIT_DESCRIPTION = "Call when the task is complete. This ends the episode.";
export const SUBMIT_SNIPPET = "Submit the completed task and end the episode";
/** PTC-Bench: `submit` carries the final answer, which its verifiers grade. Nothing says the episode ends, since a
 *  multi-turn task continues with the user's next message. */
export const SUBMIT_LINE_ANSWER = "When the task is done, call `submit` with your final answer.";
export const SUBMIT_DESCRIPTION_ANSWER = "Call when the task is complete, with your final answer.";
export const SUBMIT_SNIPPET_ANSWER = "Submit your final answer";
export const SUBMIT_ANSWER_PARAM = "Your final answer to the task.";
/** The result of a `submit` that a further user message follows (PTC-Bench multi-turn). */
export const ANSWER_SUBMITTED_TEXT = "Answer submitted.";

/** The text for a call refused because the episode has ended. */
export function endedText(reason: string): string {
	const limit = { max_tool_calls: "tool calls", max_turns: "turns", wall_clock: "time" }[reason];
	return limit ? `Limit reached (${limit}). The episode has ended.` : "The episode has ended.";
}
