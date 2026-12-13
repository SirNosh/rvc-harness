// Variant entry for conditions A and F: pi's native ReAct loop with the episode's tools (tools.ts toolSource: pi's
// read, bash, edit and write, or a benchmark's), plus `submit`. Each tool's execute is routed through the dispatcher,
// and every result is returned as the tool produced it. In benchmark runs F also gets pi's `read`, limited to the
// masked-output files, so the placeholders' paths can be opened as in Gemini CLI (user decision 2026-12-09).
// F masks old tool results with a hybrid that is applied to a copy of the context before every
// request (pi's `context` event) and never persisted: SWE-agent's last_n_observations decides which outputs are
// masked, each masked output becomes Gemini CLI's placeholder over a plain-text file holding the full output, and
// Gemini CLI's collapse step then cuts the oldest output kept in full once the history is large. Sources, mapping and
// deviations: prompts/dtc/PROVENANCE.md.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonObject, ToolResultMessage } from "@earendil-works/pi-ai";
import { createReadToolDefinition, DEFAULT_MAX_BYTES, estimateTokens, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createDispatcher } from "../core/dispatcher.ts";
import { type Log, openLog } from "../core/log.ts";
import { endedText } from "../core/render.ts";
import { fill, installSession, promptSections, type Session } from "../core/session.ts";
import { loadSpec } from "../core/spec.ts";
import { toolSource } from "../core/tools.ts";

export default async function dtc(pi: ExtensionAPI): Promise<void> {
	const spec = loadSpec();
	if (spec.variant !== "dtc" || (spec.condition !== "A" && spec.condition !== "F")) throw new Error(`dtc entry cannot run ${spec.variant}-${spec.condition}`);
	const log = openLog(spec.logDir);
	const isF = spec.condition === "F";
	const maskedDir = join(spec.logDir, "masked"); // F's saved outputs; inside the run, so the paths shown hold no user name
	const { tools, adapter } = await toolSource(spec, log);
	if (isF && adapter) tools.push(maskedRead(spec.workspace, maskedDir));
	const dispatcher = createDispatcher(spec, log, tools);

	for (const def of tools) {
		pi.registerTool({
			...def,
			// Not sent to the provider. A sequential batch runs each call's tool_call gate after the previous call has
			// executed, so a call blocked after one that ended the episode gets terminate: true and no request follows.
			executionMode: "sequential",
			async execute(toolCallId, params, signal) {
				const r = await dispatcher.call({ tool: def.name, args: params as JsonObject, origin: { tool: def.name, toolCallId }, signal });
				if (r.kind !== "done") return { content: text(r.kind === "refused" ? r.message : endedText(dispatcher.ended ?? "")), details: {}, isError: true, terminate: session.isFinal() };
				return { ...r.result, isError: r.isError, terminate: session.isFinal() };
			},
		});
	}

	const collapseBytes = COLLAPSE_TEST_THRESHOLDS[spec.model] ?? COLLAPSE_HISTORY_BYTE_THRESHOLD;
	const addendum = isF ? [fill(promptSections("dtc/system.md").masking, { N: LAST_N, COLLAPSE_KB: collapseBytes / 1024 })] : [];
	const session = installSession(pi, { spec, log, dispatcher, addendum, expectedTools: tools.map((t) => t.name), adapter });
	if (isF) maskOldOutputs(pi, log, session, collapseBytes, maskedDir);
}

const MASKED_ONLY = "Only files named in masked tool outputs can be read.";

/** Benchmark F: pi's read, refusing any path outside the masked-output directory. */
function maskedRead(cwd: string, dir: string): ToolDefinition<any, any> {
	const def = createReadToolDefinition(cwd);
	return {
		...def,
		description: `${def.description} ${MASKED_ONLY}`,
		execute(id, params, signal, onUpdate, ctx) {
			const rel = relative(dir, resolve(cwd, params.path));
			if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(MASKED_ONLY);
			return def.execute(id, params, signal, onUpdate, ctx);
		},
	};
}

/** pi's read cannot show a line over DEFAULT_MAX_BYTES (it points at bash, which a benchmark F lacks), so a saved
 *  output's longer lines are split, after the last space within the limit when there is one. No character is changed. */
function readableLines(content: string): string {
	return content
		.split("\n")
		.map((line) => {
			const parts: string[] = [];
			let rest = line;
			while (utf8(rest) > DEFAULT_MAX_BYTES) {
				let end = DEFAULT_MAX_BYTES;
				while (utf8(rest.slice(0, end)) > DEFAULT_MAX_BYTES) end -= 1024;
				if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1; // never split a surrogate pair
				const space = rest.lastIndexOf(" ", end - 1);
				const cut = space > 0 ? space + 1 : end;
				parts.push(rest.slice(0, cut));
				rest = rest.slice(cut);
			}
			return [...parts, rest].join("\n");
		})
		.join("\n");
}

const text = (t: string) => [{ type: "text" as const, text: t }];
const outputText = (m: ToolResultMessage) => m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
const utf8 = (s: string) => Buffer.byteLength(s, "utf8");
/** pi's estimate (chars/4, as for compaction) of a request's messages, for the logs. */
const contextTokens = (messages: AgentMessage[]) => messages.reduce((n, m) => n + estimateTokens(m), 0);

// ---- SWE-agent 3ea751c, sweagent/agent/history_processors.py LastNObservations (MIT) ----

/** n in every shipped config that enables last_n_observations (config/sweagent_0_7/07_fcalling.yaml:98-100 and the rest); polling stays 1. */
const LAST_N = 5;

// ---- Gemini CLI 47337ee (Apache-2.0): context/toolOutputMaskingService.ts (placeholder, previews) and
// ---- context/chatCompressionService.ts (collapse, run by core/client.ts tryMaskToolOutputs after masking) ----

const MASKING_INDICATOR_TAG = "tool_output_masked";
/** Gemini's SHELL_TOOL_NAME (run_shell_command) is pi's bash. */
const SHELL_TOOL_NAME = "bash";
/** Gemini's read_file, the retrieval tool exempt from collapse, is pi's read. */
const READ_TOOL_NAME = "read";
const COLLAPSE_HISTORY_BYTE_THRESHOLD = 256 * 1024;
const COLLAPSED_FUNCTION_RESPONSE_MAX_BYTES = 2048;
const RECENT_TURNS_PROTECTED = 3;
const MAX_EXEMPT_RETRIEVAL_HISTORY_BYTES = 64 * 1024;
/** Test only: scripted ids whose fixture outputs are far below 256 KB get a lower collapse threshold. Real model refs never match. */
const COLLAPSE_TEST_THRESHOLDS: Record<string, number> = { "scripted/dtc-F-collapse": 10 * 1024 };

/**
 * The functionResponse.response Gemini holds for a tool result, which its byte count serializes: {output} with the
 * text parts joined by "\n" (convertToFunctionResponse), or {error} for a failed call (scheduler.ts createErrorResponse).
 * pi's bash fails on a non-zero exit, which Gemini's shell reports inside its output, so bash is always {output}.
 */
const geminiResponse = (m: ToolResultMessage) => (m.isError && m.toolName !== SHELL_TOOL_NAME ? { error: outputText(m) } : { output: outputText(m) });

/** estimateTokenCountSync([part]) for a functionResponse part (utils/tokenCalculation.ts L83-147): name and JSON payload at 4 characters a token, 3,000 per nested image, floored. */
const geminiTokens = (name: string, response: object, images: number) => Math.floor(name.length / 4 + JSON.stringify(response).length / 4 + images * 3000);

/** utils/fileUtils.ts sanitizeFilenamePart. */
const sanitizeFilenamePart = (part: string) => part.replace(/[^a-zA-Z0-9_-]/g, "_");

function formatSimplePreview(content: string): string {
	const lines = content.split("\n");
	if (lines.length <= 20) return content;
	const head = lines.slice(0, 10);
	const tail = lines.slice(-10);
	return `${head.join("\n")}\n\n... [${lines.length - head.length - tail.length} lines omitted] ...\n\n${tail.join("\n")}`;
}

/** formatShellPreview of {output: content}. Its root exitCode/error additions never apply: bash's response is always {output}. */
function formatShellPreview(content: string): string {
	const parts = content.split(/^(Output|Error|Exit Code|Signal|Background PIDs|Process Group PGID): /m);
	if (parts.length < 3) return formatSimplePreview(content);
	const previewParts: string[] = [];
	if (parts[0].trim()) previewParts.push(formatSimplePreview(parts[0].trim()));
	for (let i = 1; i < parts.length; i += 2) {
		const name = parts[i];
		const sectionContent = parts[i + 1]?.trim() || "";
		previewParts.push(name === "Output" ? `Output: ${formatSimplePreview(sectionContent)}` : `${name}: ${sectionContent}`);
	}
	return previewParts.join("\n");
}

/** calculateHistoryByteSize on pi's messages: text, tool responses as JSON, image data. Tool-call arguments and thinking (Gemini strips thoughts) do not count. */
function historyBytes(messages: AgentMessage[]): number {
	let bytes = 0;
	for (const m of messages) {
		if (m.role === "toolResult") {
			bytes += utf8(JSON.stringify(geminiResponse(m)));
			for (const c of m.content) if (c.type === "image") bytes += utf8(c.data);
		} else if (m.role === "compactionSummary" || m.role === "branchSummary") {
			bytes += utf8(m.summary);
		} else if ("content" in m) {
			const content = m.content as string | { type: string; text?: string }[];
			if (typeof content === "string") bytes += utf8(content);
			else for (const c of content) if (c.type === "text" && c.text) bytes += utf8(c.text);
		}
	}
	return bytes;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** collapseOlderFunctionResponses' collapseString: the first 2,048 bytes, cut at a grapheme boundary, then the marker. */
function collapseString(str: string): string {
	const totalBytes = utf8(str);
	if (totalBytes <= COLLAPSED_FUNCTION_RESPONSE_MAX_BYTES) return str;
	let preview = "";
	let currentBytes = 0;
	for (const { segment } of segmenter.segment(str)) {
		const segmentBytes = utf8(segment);
		if (currentBytes + segmentBytes > COLLAPSED_FUNCTION_RESPONSE_MAX_BYTES) break;
		preview += segment;
		currentBytes += segmentBytes;
	}
	return `${preview}\n... [Tool output collapsed from previous turn: ${totalBytes - currentBytes} bytes omitted to conserve memory] ...`;
}

/**
 * collapseOlderFunctionResponses, run when the history reaches the byte threshold. Gemini's history is the messages up
 * to the last assistant message (the request's own tool results join it only after this step). Tool turns (the results
 * of one reply) before the newest RECENT_TURNS_PROTECTED are older; the newest older turns holding a read keep their
 * text while they fit in MAX_EXEMPT_RETRIEVAL_HISTORY_BYTES; every other older output has its string cut and loses its
 * images. Composition: only outputs shown in full are cut; a placeholder never is. Edits `messages`.
 */
function collapse(messages: AgentMessage[], elided: Set<number>, threshold: number): { bytes: number; cut: number[] } {
	const history = messages.slice(0, messages.findLastIndex((m) => m.role === "assistant") + 1);
	const bytes = historyBytes(history);
	const turns: number[][] = [];
	history.forEach((m, i) => {
		if (m.role !== "toolResult") return;
		if (history[i - 1]?.role === "toolResult") turns.at(-1)!.push(i);
		else turns.push([i]);
	});
	if (bytes < threshold || turns.length <= RECENT_TURNS_PROTECTED) return { bytes, cut: [] };
	const older = turns.slice(0, -RECENT_TURNS_PROTECTED);
	let remainingExemptBytes = MAX_EXEMPT_RETRIEVAL_HISTORY_BYTES;
	const preservedExemptTurns = new Set<number[]>();
	for (let t = older.length - 1; t >= 0 && remainingExemptBytes > 0; t--) {
		if (!older[t].some((i) => (history[i] as ToolResultMessage).toolName === READ_TOOL_NAME)) continue;
		const turnBytes = historyBytes(older[t].map((i) => history[i]));
		if (turnBytes > remainingExemptBytes) break;
		preservedExemptTurns.add(older[t]);
		remainingExemptBytes -= turnBytes;
	}
	const cut: number[] = [];
	for (const turn of older) {
		for (const i of turn) {
			if (elided.has(i)) continue;
			const m = messages[i] as ToolResultMessage;
			const hasImages = m.content.some((c) => c.type === "image");
			if (m.toolName === READ_TOOL_NAME && preservedExemptTurns.has(turn)) {
				if (hasImages) messages[i] = { ...m, content: m.content.filter((c) => c.type === "text") };
				continue;
			}
			const response = geminiResponse(m);
			const s = "output" in response ? response.output : response.error;
			const collapsed = collapseString(s);
			if (collapsed !== s || hasImages) {
				messages[i] = { ...m, content: text(collapsed) };
				cut.push(i);
			}
		}
	}
	return { bytes, cut };
}

/**
 * SWE-agent's Agent.messages applies the processor to the history before every query and keeps the full outputs.
 * Observations are the instance template (pi's user message, never elided: it is SWE-agent's first observation) and
 * one per tool result; with polling = 1 all but the last n tool results are elided. An elided output becomes Gemini's
 * placeholder only if that saves tokens, by Gemini's own measure and comparison (toolOutputMaskingService.ts L121,
 * L242-245: `savings = tokens - newTaskTokens`, masked `if (savings > 0)`); otherwise it stays in full. Decided once:
 * the output is saved as plain text on its first masking and later requests reuse the decision and the placeholder,
 * so it is byte-identical in every request. Gemini's collapse then runs on the result, as Gemini runs it after masking.
 */
function maskOldOutputs(pi: ExtensionAPI, log: Log, session: Session, collapseBytes: number, dir: string): void {
	const placeholders = new Map<string, string | null>(); // toolCallId -> placeholder, or null when it would not be smaller
	let made = false;
	let prevElided = new Set<string>();
	let prevState = JSON.stringify([[], []]);

	pi.on("context", (e) => {
		try {
			const messages = [...e.messages];
			const results = messages.flatMap((m, i) => (m.role === "toolResult" ? [i] : []));
			const older = results.slice(0, Math.max(0, results.length - LAST_N));
			const elided: number[] = [];
			const saved: string[] = [];
			const unused: string[] = [];
			for (const i of older) {
				const m = messages[i] as ToolResultMessage;
				let placeholder = placeholders.get(m.toolCallId);
				if (placeholder === undefined) {
					if (!made) {
						mkdirSync(dir, { recursive: true });
						made = true;
					}
					const content = outputText(m);
					const filePath = join(dir, `${sanitizeFilenamePart(m.toolName).toLowerCase()}_${sanitizeFilenamePart(m.toolCallId).toLowerCase()}_${Math.random().toString(36).substring(7)}.txt`);
					writeFileSync(filePath, readableLines(content), "utf-8");
					const preview = m.toolName === SHELL_TOOL_NAME ? formatShellPreview(content) : content.length > 500 ? `${content.slice(0, 250)}\n... [TRUNCATED] ...\n${content.slice(-250)}` : content;
					const maskedSnippet = `<${MASKING_INDICATOR_TAG}>\n${preview}\n\nOutput too large. Full output available at: ${filePath}\n</${MASKING_INDICATOR_TAG}>`;
					const tokens = geminiTokens(m.toolName, geminiResponse(m), m.content.filter((c) => c.type === "image").length);
					const savings = tokens - geminiTokens(m.toolName, { output: maskedSnippet }, 0);
					placeholder = savings > 0 ? maskedSnippet : null;
					placeholders.set(m.toolCallId, placeholder);
					(savings > 0 ? saved : unused).push(filePath); // written before the check, as Gemini writes it
				}
				if (placeholder === null) continue;
				messages[i] = { ...m, content: text(placeholder) };
				elided.push(i);
			}
			const { bytes, cut } = collapse(messages, new Set(elided), collapseBytes);

			const id = (i: number) => (messages[i] as ToolResultMessage).toolCallId;
			const elidedIds = elided.map(id);
			const state = JSON.stringify([elidedIds, cut.map(id)]);
			const changed = state !== prevState; // the request differs from the previous one in what is masked or cut
			const masked = elidedIds.filter((x) => !prevElided.has(x)).length;
			prevState = state;
			prevElided = new Set(elidedIds);
			if (!changed && elided.length + cut.length + unused.length === 0) return; // unused: a file was written, so the event lists it
			const tokensBefore = contextTokens(e.messages);
			const tokensAfter = contextTokens(messages);
			log.write("masking", {
				config: "dtc-F",
				forReply: session.replies() + 1,
				changed,
				masked,
				elided: elided.length,
				keptBySize: older.length - elided.length,
				saved,
				unused,
				collapsed: cut.length,
				historyBytes: bytes,
				tokensBefore,
				tokensAfter,
				tokensSaved: tokensBefore - tokensAfter,
			});
			if (changed) session.markNextUsage({ firstAfterMasking: true });
			return { messages };
		} catch (err) {
			log.write("hook_error", { hook: "context", error: err instanceof Error ? err.stack : String(err) });
		}
	});

	// The masking events above list every saved file.
	pi.on("session_shutdown", () => {
		if (!made) return;
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
			log.write("masked_outputs_removed", { dir, files: placeholders.size });
		} catch (err) {
			log.write("hook_error", { hook: "session_shutdown", error: err instanceof Error ? err.stack : String(err) });
		}
	});
}
