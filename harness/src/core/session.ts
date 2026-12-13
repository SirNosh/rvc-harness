// Hooks shared by every variant entry (dtc, codex, python): pi's default system prompt with the pinned rules and the
// variant's addendum (benchmark runs: the generic preamble instead of pi's coding one), the `submit` tool with the
// follow-up turns of a multi-turn task, the payload hook with the one-call flags and the tool-set and stable-prompt
// assertions, the one-call-per-reply gate, usage logging, compaction logging and C/D's pause restatement, the settle
// handler, the wall clock, and shutdown with the benchmark's grade.
// Also the prompt-file helpers and the Windows process-tree kill. This module is imported from plain Node (the runner,
// the policies), so it takes nothing but types from pi.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "./dispatcher.ts";
import type { Log } from "./log.ts";
import type { Adapter } from "./mcp.ts";
import {
	ANSWER_SUBMITTED_TEXT,
	endedText,
	MULTI_CALL_TEXT,
	SUBMIT_ANSWER_PARAM,
	SUBMIT_DESCRIPTION,
	SUBMIT_DESCRIPTION_ANSWER,
	SUBMIT_LINE,
	SUBMIT_LINE_ANSWER,
	SUBMIT_SNIPPET,
	SUBMIT_SNIPPET_ANSWER,
} from "./render.ts";
import type { EpisodeSpec } from "./spec.ts";

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "prompts");

/** pi's rule for bash without grep/find/ls (system-prompt.ts buildRules). */
const BASH_FILE_OPS_RULE = "Use bash for file operations like ls, rg, find";

/** The `<!-- name -->` sections of a file under harness/prompts. */
export function promptSections(file: string): Record<string, string> {
	const parts = readFileSync(join(PROMPTS, file), "utf8").split(/^<!-- ([\w-]+) -->\r?\n/m);
	const out: Record<string, string> = {};
	for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1].trim();
	return out;
}

/** Replaces `{NAME}` placeholders; throws if any `{UPPER_CASE}` placeholder is left, so no prompt ships half-filled. */
export function fill(template: string, vars: Record<string, string | number>): string {
	const text = template.replace(/\{([A-Z_]+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
	const left = text.match(/\{[A-Z_]+\}/g);
	if (left) throw new Error(`unfilled prompt placeholders: ${left.join(", ")}`);
	return text;
}

/** fill() for a template with one `{CALL}` slot. The call line goes in after filling, so a tool's output is never read as a placeholder. */
export function fillWithCall(template: string, vars: Record<string, string | number>, call: string): string {
	const [head, tail] = template.split("{CALL}");
	return `${fill(head, vars)}${call}${fill(tail, vars)}`;
}

export interface SessionOptions {
	spec: EpisodeSpec;
	log: Log;
	dispatcher: Dispatcher;
	/** Addendum parts before the submit line: the code-mode interface (B–E), then the condition protocol (none for A). */
	addendum: string[];
	/** The variant's own tool names. Every provider request must declare exactly these plus `submit`. */
	expectedTools: string[];
	/** C/D: the block reason when `toolName` (including `submit`) may not run because a block is paused, else undefined. */
	isBlockPaused?: (toolName: string) => string | undefined;
	/** C/D: while a script is paused, the model tool call whose result showed the pause, and the text restating it. */
	pendingPause?: () => { toolCallId: string; text: string } | undefined;
	/** D: a `submit` that a further user message follows stops the paused script first (its remaining code never runs). */
	onTurnEnd?: () => Promise<void>;
	/** Variant cleanup (kill the kernel or host) at shutdown. */
	onShutdown?: () => Promise<void>;
	/** Benchmark runs: graded at shutdown, then closed. */
	adapter?: Adapter;
}

export interface Session {
	/** True once the episode has ended or the reply cap is reached; tools set `terminate` from it so no further request is made. */
	isFinal(): boolean;
	/** Replies so far; a request being prepared produces reply `replies() + 1`. */
	replies(): number;
	/** Adds fields to the next reply's `usage` event (F: the marker on the first request after a masking change). */
	markNextUsage(fields: Record<string, unknown>): void;
}

/** Call after registering the variant's tools, so `submit` is declared last. */
export function installSession(pi: ExtensionAPI, o: SessionOptions): Session {
	const { spec, log, dispatcher } = o;
	const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
	const expected = [...o.expectedTools, "submit"].sort();
	const coding = spec.benchmark === "coding";
	// PTC-Bench grades a final answer, so its `submit` carries one.
	const withAnswer = spec.benchmark === "ptc";
	// Coding: the same rules in all 10 configurations; pi drops the duplicates where the tools are declared (A, F) and
	// keeps them where they exist only inside scripts (B–E). Order as pi's own: the bash rule, then read, bash, edit,
	// write. Benchmark runs: pi's coding rules go with its preamble (customPrompt).
	const pinnedGuidelines = coding ? [BASH_FILE_OPS_RULE, ...dispatcher.tools.flatMap((t) => t.promptGuidelines ?? [])] : [];
	const bench = coding ? undefined : promptSections("benchmarks.md");
	const addendum = [...(withAnswer ? [bench!["ptc-rules"]] : []), ...o.addendum, withAnswer ? SUBMIT_LINE_ANSWER : SUBMIT_LINE].join("\n\n");
	const answers: string[] = [];
	let turn = 1; // user messages sent so far
	let promptSha: string | undefined;
	let replies = 0;
	let requests = 0;
	let requestAt = 0; // when the latest request was sent, for each reply's latency
	let callsThisReply = 0;
	let violations = 0;
	let lastError: string | undefined;
	let wallTimer: NodeJS.Timeout | undefined;
	let runActive = false; // between pi's agent_start and agent_end
	let compactions = 0;
	let compacting: Record<string, unknown> | undefined; // from session_before_compact to session_compact
	let cancelledCompaction = false;
	const unlogged: Record<string, unknown>[] = []; // compactions written at the next reply, with its usage
	let lastCacheRead: number | undefined;
	let usageMarks: Record<string, unknown> = {};
	const replyCapReached = () => spec.limits.maxTurns !== null && replies >= spec.limits.maxTurns;
	const isFinal = () => dispatcher.ended !== null || replyCapReached();
	const violation = (kind: string, data: Record<string, unknown> = {}) => {
		violations++;
		log.write("violation", { kind, reply: replies, ...data });
	};

	pi.registerTool({
		name: "submit",
		label: "submit",
		description: withAnswer ? SUBMIT_DESCRIPTION_ANSWER : SUBMIT_DESCRIPTION,
		promptSnippet: withAnswer ? SUBMIT_SNIPPET_ANSWER : SUBMIT_SNIPPET,
		parameters: (withAnswer
			? { type: "object", properties: { answer: { type: "string", description: SUBMIT_ANSWER_PARAM } }, required: ["answer"] }
			: { type: "object", properties: {} }) as any,
		executionMode: "sequential",
		async execute(_id, params: { answer?: string }) {
			if (withAnswer) answers.push(String(params.answer));
			const text = (t: string) => [{ type: "text" as const, text: t }];
			// A multi-turn task: the run stops here and pi's loop takes the queued follow-up as the next user message.
			if (turn < spec.task.turns.length) {
				log.write("turn_submitted", { turn, reply: replies, answer: params.answer });
				await o.onTurnEnd?.();
				pi.sendUserMessage(spec.task.turns[turn++], { deliverAs: "followUp" });
				return { content: text(ANSWER_SUBMITTED_TEXT), details: {}, terminate: true };
			}
			dispatcher.end("submit");
			return { content: text(endedText("submit")), details: {}, terminate: true };
		},
	});

	pi.on("session_start", (_e, ctx) => {
		dispatcher.bind(ctx);
		wallTimer = setTimeout(() => {
			dispatcher.end("wall_clock");
			ctx.abort();
		}, spec.limits.wallClockMs);
		wallTimer.unref();
	});

	// Edits pi's default prompt in place (runner.ts emitBeforeAgentStart); returning {systemPrompt} would replace it.
	// The options are rebuilt for every run, so this runs every time.
	pi.on("before_agent_start", (e) => {
		if (bench) e.systemPromptOptions.customPrompt = bench.preamble;
		e.systemPromptOptions.promptGuidelines.push(...pinnedGuidelines);
		e.systemPromptOptions.appendSystemPrompt = addendum;
		// Benchmark runs have no <cwd>: pi's cwd is a Windows folder no benchmark tool can reach, and LOCA's own runner
		// names no workspace. pi always renders the section, so the prompt is forced to its own text without it.
		if (bench) e.systemPromptOptions.forceSystemPrompt = e.systemPrompt.replace(`\n\n<cwd>\n${e.systemPromptOptions.cwd.replace(/\\/g, "/")}\n</cwd>`, "");
	});

	// pi swallows exceptions from this hook and sends the unmodified payload, so everything is caught and logged here.
	pi.on("before_provider_request", (event, ctx) => {
		try {
			const p = { ...(event.payload as Record<string, any>) };
			const api = ctx.model?.api;
			const provider = ctx.model?.provider;
			if (api === "anthropic-messages") p.tool_choice = { ...(p.tool_choice ?? { type: "auto" }), disable_parallel_tool_use: true };
			if (api === "openai-responses" || api === "openai-codex-responses" || api === "openai-completions") p.parallel_tool_calls = false;
			if (provider === "openrouter" && api === "openai-completions") p.usage = { include: true };
			const tools = ((p.tools ?? []) as any[]).map((t) => t.name ?? t.function?.name ?? t.custom?.name).sort();
			const system = systemText(api, p);
			const systemSha = sha256(system);
			const n = ++requests;
			requestAt = Date.now();
			if (promptSha === undefined) {
				promptSha = systemSha;
				log.write("system_prompt", { sha256: systemSha, chars: system.length, text: system });
			}
			log.payload({ n, api, provider, model: ctx.model?.id, payload: p });
			log.write("provider_request", { n, api, provider, model: ctx.model?.id, tools, systemSha, parallel_tool_calls: p.parallel_tool_calls, tool_choice: p.tool_choice });
			const toolsOk = tools.length === expected.length && tools.every((t, i) => t === expected[i]);
			if (!toolsOk || systemSha !== promptSha) {
				log.write("assert_failed", { n, toolsOk, tools, expected, systemOk: systemSha === promptSha, systemSha, promptSha });
				dispatcher.end("harness_error", "provider payload does not match the configuration");
				ctx.abort();
			}
			return p;
		} catch (err) {
			log.write("hook_error", { hook: "before_provider_request", error: err instanceof Error ? err.stack : String(err) });
		}
	});

	pi.on("turn_start", () => {
		callsThisReply = 0;
	});

	pi.on("tool_call", (e) => {
		if (e.parentToolCallId) return; // nested calls are not model replies
		callsThisReply++;
		if (callsThisReply > 1) {
			violation("multi_call", { toolName: e.toolName, toolCallId: e.toolCallId, index: callsThisReply });
			return { block: true, reason: MULTI_CALL_TEXT, terminate: isFinal() };
		}
		const paused = o.isBlockPaused?.(e.toolName);
		if (paused) {
			violation("call_while_paused", { toolName: e.toolName, toolCallId: e.toolCallId });
			return { block: true, reason: paused, terminate: isFinal() };
		}
	});

	pi.on("message_end", (e) => {
		const m = e.message;
		if (m.role !== "assistant") return;
		replies++;
		const calls = m.content.filter((c) => c.type === "toolCall").map((c) => c.name);
		lastError = m.errorMessage;
		const u = m.usage;
		const after = unlogged.splice(0);
		const marks = usageMarks;
		usageMarks = {};
		log.write("usage", {
			reply: replies,
			provider: m.provider,
			model: m.model,
			responseId: m.responseId,
			stopReason: m.stopReason,
			errorMessage: m.errorMessage,
			request: requests,
			ms: Date.now() - requestAt, // from the request being sent to the reply's end
			uncached: u.input,
			cacheRead: u.cacheRead,
			cacheWrite: u.cacheWrite,
			cacheWrite1h: u.cacheWrite1h ?? 0, // the part of cacheWrite with 1 h retention (Anthropic only)
			contextTokens: u.input + u.cacheRead + u.cacheWrite, // the prompt as the provider counted it
			output: u.output,
			reasoning: u.reasoning, // thinking tokens, a subset of output; undefined when the provider does not report them
			cost: u.cost.total,
			costParts: { input: u.cost.input, output: u.cost.output, cacheRead: u.cost.cacheRead, cacheWrite: u.cost.cacheWrite },
			toolCalls: calls,
			firstAfterCompaction: after.length ? after.map((c) => c.n) : undefined,
			...marks,
		});
		for (const c of after) log.write("compaction", { ...c, tokensAfter: u.input + u.cacheRead + u.cacheWrite, tokensAfterSource: "next_request_usage", cacheReadAfter: u.cacheRead });
		if (m.stopReason !== "error") lastCacheRead = u.cacheRead; // a failed request reports no usage
		// OpenAI's tokens-per-minute 429 text links its billing page, and pi's retry check treats any "billing" mention as
		// a non-retryable account error. Dropping that sentence (logged above in full) lets pi's retry policy handle it.
		if (m.stopReason === "error" && /rate limit reached .* tokens per min/i.test(m.errorMessage ?? ""))
			return { message: { ...m, errorMessage: m.errorMessage!.replace(/\s*You can increase your rate limit by adding a payment method[^]*$/, "") } };
	});

	pi.on("agent_start", () => {
		runActive = true;
	});
	pi.on("agent_end", () => {
		runActive = false;
	});

	// Compaction is pi's (settings.json): it runs before a request once the context passes the window minus the reserve,
	// and on overflow, then retries once. Every compaction is an outcome: logged as `compaction` at the next reply, whose
	// usage gives the tokens after and the cache read after. The summary requests bypass the payload hook, the message
	// events and the dispatcher (pi's compaction.ts completeSummarization), so they are neither checked nor counted here.
	pi.on("session_before_compact", (e) => {
		// After a run has ended, pi compacts for the next prompt. An episode has none (agent_before_settle never continues
		// a run), so that compaction would be a summary request nothing reads. Overflow recovery (willRetry) is kept.
		if (!runActive && !e.willRetry) {
			cancelledCompaction = true;
			log.write("compaction_cancelled", { afterReply: replies, reason: e.reason, tokensBefore: e.preparation.tokensBefore, why: "the run has ended; no request follows" });
			return { cancel: true };
		}
		const p = e.preparation;
		const summarized = [...p.messagesToSummarize, ...p.turnPrefixMessages];
		const pause = o.pendingPause?.();
		const first = e.branchEntries.findIndex((x) => x.id === p.firstKeptEntryId);
		const shown = pause && e.branchEntries.findIndex((x) => x.type === "message" && x.message.role === "toolResult" && x.message.toolCallId === pause.toolCallId);
		compacting = {
			config: `${spec.variant}-${spec.condition}`,
			afterReply: replies,
			isSplitTurn: p.isSplitTurn,
			messagesSummarized: summarized.length,
			thinkingBlocksDropped: summarized.reduce((n, m) => n + (m.role === "assistant" ? m.content.filter((c) => c.type === "thinking").length : 0), 0),
			cacheReadBefore: lastCacheRead,
			// C/D: the pause stays visible when the result that showed it is at or after the cut; otherwise it is restated.
			pause: pause ? { toolCallId: pause.toolCallId, kept: shown! >= first, restated: shown! < first } : null,
		};
	});

	pi.on("session_compact", (e) => {
		const c = e.compactionEntry;
		const u = c.usage;
		unlogged.push({
			n: ++compactions,
			...compacting,
			reason: e.reason,
			willRetry: e.willRetry,
			tokensBefore: c.tokensBefore,
			firstKeptEntryId: c.firstKeptEntryId,
			summaryChars: c.summary.length,
			summaryUsage: u
				? {
						uncached: u.input,
						cacheRead: u.cacheRead,
						cacheWrite: u.cacheWrite,
						cacheWrite1h: u.cacheWrite1h ?? 0,
						output: u.output,
						reasoning: u.reasoning,
						cost: u.cost.total,
						costParts: { input: u.cost.input, output: u.cost.output, cacheRead: u.cost.cacheRead, cacheWrite: u.cost.cacheWrite },
					}
				: null,
		});
		compacting = undefined;
	});

	pi.on("session_compact_failed", (e) => {
		compacting = undefined;
		if (cancelledCompaction) return void (cancelledCompaction = false); // logged as compaction_cancelled
		log.write("compaction_failed", { afterReply: replies, reason: e.reason, willRetry: e.willRetry, aborted: e.aborted, errorMessage: e.errorMessage });
	});

	// C/D: a compaction can summarize away the tool result that showed a pending pause. Each request that no longer holds
	// it gets the restatement appended as a user message, until the pause resolves. Per request only: the session
	// transcript is unchanged, so a later summary never carries a stale pause, and the cached prefix is untouched.
	const pendingPause = o.pendingPause;
	if (pendingPause) pi.on("context", (e) => {
		try {
			const p = pendingPause();
			if (!p || e.messages.some((m) => m.role === "toolResult" && m.toolCallId === p.toolCallId)) return;
			log.write("pause_restated", { forReply: replies + 1, toolCallId: p.toolCallId });
			return { messages: [...e.messages, { role: "user", content: [{ type: "text", text: p.text }], timestamp: Date.now() }] };
		} catch (err) {
			log.write("hook_error", { hook: "context", error: err instanceof Error ? err.stack : String(err) });
		}
	});

	pi.on("provider_stream_event", (e) => {
		const d = e.data as Record<string, any> | null;
		const usage = d?.usage ?? d?.message?.usage ?? d?.response?.usage;
		if (usage) log.write("raw_usage", { api: e.api, model: e.model, usage });
	});

	// Never continues the run: a reply without a tool call ends the episode.
	pi.on("agent_before_settle", (e) => {
		if (dispatcher.ended) return;
		if (e.outcome !== "completed") return void dispatcher.end(e.outcome === "aborted" ? "aborted" : "model_error", lastError);
		// Settling after tool calls only happens when every result set terminate, i.e. one of the two cases above.
		if (replyCapReached()) return void dispatcher.end("max_turns");
		dispatcher.end("no_tool_call");
	});

	pi.on("session_shutdown", async () => {
		clearTimeout(wallTimer);
		await o.onShutdown?.();
		if (!dispatcher.ended) dispatcher.end("aborted", "session shut down before the episode ended");
		for (const c of unlogged.splice(0)) log.write("compaction", { ...c, tokensAfter: null, tokensAfterSource: "none: no reply followed" });
		// The benchmark grades the episode as it stands, whatever ended it; a PTC-Bench run without a submitted answer fails.
		if (o.adapter) {
			try {
				log.write("grade", { answers: withAnswer ? answers : undefined, grade: await o.adapter.grade(answers) });
			} catch (err) {
				log.write("hook_error", { hook: "grade", error: err instanceof Error ? err.stack : String(err) });
			}
			await o.adapter.close().catch((err) => log.write("hook_error", { hook: "adapter_close", error: err instanceof Error ? err.stack : String(err) }));
		}
		log.write("episode_end", { reason: dispatcher.ended, submitted: dispatcher.ended === "submit", toolCalls: dispatcher.toolCalls, replies, requests, violations });
	});

	return {
		isFinal,
		replies: () => replies,
		markNextUsage(fields) {
			Object.assign(usageMarks, fields);
		},
	};
}

/** The system text a provider payload carries, for the stable-prompt check. */
function systemText(api: string | undefined, p: Record<string, any>): string {
	const join = (c: unknown) => (typeof c === "string" ? c : ((c ?? []) as { text?: string }[]).map((b) => b.text ?? "").join(""));
	if (api === "anthropic-messages") return join(p.system);
	const first = api === "openai-completions" ? p.messages?.[0] : p.input?.[0];
	return first?.role === "system" || first?.role === "developer" ? join(first.content) : "";
}

/** Kills a process and all its descendants (Windows: taskkill /T /F). Missing processes are ignored. */
export function killTree(pid: number): void {
	try {
		if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
		else process.kill(-pid, "SIGKILL");
	} catch {
		// already exited
	}
}
