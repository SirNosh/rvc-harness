// Variant entry for conditions B–E: OpenAI Codex Code Mode (tag rust-v0.173.0) on pi, driving Codex's prebuilt
// codex-code-mode-host (V8) over gRPC/stdio. The episode's tools (tools.ts toolSource: pi's read, bash, edit and write,
// or a benchmark's) exist only inside scripts, as nested tools (tools.read, …); the model has `exec` (B, E) or `exec`
// and `wait` (C, D), plus `submit`. One
// transport change: `exec` is a JSON function tool `{code}` instead of a freeform grammar tool, so non-OpenAI models
// can call it (prompts/codex/PROVENANCE.md lists every deviation).
// No yields: every Execute and Wait asks for 2^53-1 ms, so a script runs until it ends or the harness pauses it, and a
// yield_control() yield is absorbed (an internal Wait, items merged). So at most one cell is ever live.
// E appends the script's tool-call trace when it ends. C/D: nested call k is completed at once and the gate keeps the
// script's next call from running; when that call arrives (or at once, when gathered calls already wait), the
// observation is ended with YieldObservation (a native RPC): the model sees the native "Script running" output plus
// call k, and `wait` releases the gate. A script that ends instead shows its last call with its result, so it never
// pauses after its last call (user decision 2026-12-10). C blocks exec and submit while paused. In D, exec while
// paused replans: Terminate the paused cell, cancel its gate waiters, then Execute the new code.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Host, type Msg } from "../codex/host.ts";
import {
	DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS,
	type OutcomeKind,
	type ToolDefinition,
	augmentToolDefinition,
	buildExecToolDescriptionAndDefinitions,
	outputHeader,
	parseExecSource,
	scriptStatus,
	waitToolParameters,
} from "../codex/text.ts";
import { createDispatcher } from "../core/dispatcher.ts";
import { openLog } from "../core/log.ts";
import { callLine, cap, endedText, json, lastCallText, pauseText, resultText, traceText } from "../core/render.ts";
import { fill, fillWithCall, installSession, promptSections } from "../core/session.ts";
import { loadSpec } from "../core/spec.ts";
import { scriptDescription, scriptValue, toolSource } from "../core/tools.ts";

/** Every Execute's and Wait's yield_time_ms: the largest a pragma may ask for, so no timer yield ever fires (the
 *  pinned host accepts it: a 12 s script neither yields an Execute nor a Wait under it). */
const NO_YIELD_MS = Number.MAX_SAFE_INTEGER;

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
/** C/D: a nested call that has run and been completed: shown as the pause (held) once the script's next call arrives,
 *  which then waits at the gate, or with the script's result. At most one exists: the gate serializes calls. */
interface Held {
	cellId: string;
	index: number;
	line: string;
	sequence: number;
	seq: number;
	/** Set once the pause is shown: the exec or wait call whose result showed it, and the text restating it. */
	restate?: { toolCallId: string; text: string };
}
/** One observation as the model gets it: the last outcome, plus the items and host time of every yield absorbed before it. */
interface Observed {
	outcome: Msg;
	items: Content[];
	ns: number;
}

export default async function codex(pi: ExtensionAPI): Promise<void> {
	const spec = loadSpec();
	if (spec.variant !== "codex" || !["B", "C", "D", "E"].includes(spec.condition)) throw new Error(`codex entry cannot run ${spec.variant}-${spec.condition}`);
	const log = openLog(spec.logDir);
	const { tools, adapter } = await toolSource(spec, log);
	const dispatcher = createDispatcher(spec, log, tools);
	const gated = spec.condition === "C" || spec.condition === "D";
	const sys = promptSections("codex/system.md");
	const tCap = spec.limits.tCap;

	// The tools as Codex function tools, sorted by name as Codex sorts nested tools: their description, parameters and
	// outputSchema, as JSON, the form a provider would receive them in. A tool without an outputSchema resolves with its
	// text (scriptValue), so it is declared `Promise<string>`, as Python declares it a `str`; Codex would say `unknown`
	// (user decision 2026-12-10, so the two code modes compare).
	const defs = tools
		.map((t): ToolDefinition => ({
			name: t.name,
			tool_name: { name: t.name },
			description: scriptDescription(t),
			kind: "function",
			input_schema: JSON.parse(json(t.parameters)),
			output_schema: t.outputSchema === undefined ? { type: "string" } : JSON.parse(json(t.outputSchema)),
		}))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const toolByName = new Map(tools.map((t) => [t.name, t]));
	// What the host gets: Legacy catalog descriptions (declaration appended), schemas stripped, sorted by name.
	const hostTools = defs.map((d) => ({ name: d.name, tool_name: d.tool_name, description: augmentToolDefinition(d).description, kind: 1 }));
	const [execDescription] = buildExecToolDescriptionAndDefinitions(defs, {}, DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS, true, "hidden", "catalog", false, {
		exec: { description: promptSections("codex/exec.md").description },
	});

	let active: { executionId?: string; waitId?: string; cellId?: string } | undefined; // the Execute or Wait now observing
	let held: Held | undefined;
	let unshown: Held | undefined; // run and completed, not yet shown
	let queued = 0; // the gated cell's calls that have arrived and not yet returned from the dispatcher
	const live = new Set<string>(); // started, not yet closed: terminated on shutdown
	const closed = new Set<string>(); // ended or terminated: a ToolCall still arriving from one never runs
	const execCallIds = new Map<string, string>(); // execution_id -> the model's exec call id
	const traces = new Map<string, { seq: number; line: string }[]>(); // per cell, for E
	const callsPerCell = new Map<string, number>(); // per cell, numbers C/D pauses
	const notes: string[] = []; // notify() texts, buffered into the next result

	const host = await Host.start(join(spec.logDir, "codex-host.stderr.log"), {
		toolCall: (tc) => void onToolCall(tc).catch((err) => log.write("hook_error", { hook: "codex.toolCall", error: err instanceof Error ? err.stack : String(err) })),
		sessionEvent(ev) {
			log.write("codex_event", ev);
			if (ev.event === "cell_closed") {
				live.delete(ev.cell_closed.cell_id);
				closed.add(ev.cell_closed.cell_id);
			}
			if (ev.event === "notification") {
				notes.push(ev.notification.text);
				host.call("AcknowledgeNotification", { notification_id: ev.notification.notification_id }).catch((err) => log.write("codex_rpc_error", { rpc: "AcknowledgeNotification", error: String(err) }));
			}
		},
		exit: (code) => log.write("codex_host_exit", { code }),
	});
	log.write("codex_host", { pid: host.pid, opened: host.opened, nestedTools: defs.map((d) => d.name), execDescriptionChars: execDescription.length, yieldTimeMs: NO_YIELD_MS });

	/** E's trace: its lines are cut one by one (callLine), as Python's trace and C's pauses are, so the trace as a whole is not. */
	const uncut = new WeakSet<Content>();
	const reply = (content: Content[], isError = false) => ({ content: content.map((c) => (c.type === "text" && !uncut.has(c) ? { ...c, text: cap(c.text, tCap) } : c)), details: {}, isError, terminate: session.isFinal() });
	const text = (t: string): Content => ({ type: "text", text: t });
	const fail = (where: string, err: unknown) => {
		log.write("hook_error", { hook: where, error: err instanceof Error ? err.stack : String(err) });
		dispatcher.end("harness_error", String(err));
		return reply([text(endedText("harness_error"))], true);
	};
	/** Codex marks a script that threw as failed (success: false); yielded and terminated results are not errors. */
	const failed = (o: Observed) => o.outcome.outcome === "completed" && o.outcome.completed?.error_text != null;

	/** C/D: ends the current observation at a pause. B/E never send it. */
	function yieldActive(): void {
		const a = active;
		if (!a) return;
		const observation = a.waitId ? { wait_id: a.waitId } : { execution_id: a.executionId };
		log.write("codex_yield_observation", { ...observation, cellId: a.cellId });
		host.call("YieldObservation", observation).catch((err) => log.write("codex_rpc_error", { rpc: "YieldObservation", error: String(err) }));
	}

	/** The episode has ended (a call was refused, or pi aborted the tool): terminate the cell so its exec or wait returns now. */
	function stopCell(cellId: string | undefined): void {
		if (cellId === undefined) return;
		log.write("codex_stop_on_end", { cellId, reason: dispatcher.ended });
		host.call("Terminate", { cell_id: cellId }).catch((err) => log.write("codex_rpc_error", { rpc: "Terminate", cellId, error: String(err) }));
	}

	async function onToolCall(tc: Msg): Promise<void> {
		const name: string = tc.tool_name.name;
		const input = tc.input_json ? Buffer.from(tc.input_json).toString("utf8") : undefined;
		log.write("codex_tool_call", { cellId: tc.cell_id, sequence: tc.sequence, runtimeId: tc.runtime_tool_call_id, invocationId: tc.invocation_id, name, input });
		if (closed.has(tc.cell_id)) return log.write("codex_call_from_closed_cell", { cellId: tc.cell_id, sequence: tc.sequence, name }); // the host has dropped it
		const complete = (outcome: Msg) =>
			host.call("CompleteToolCall", { invocation_id: tc.invocation_id, ...outcome }).then(
				() => log.write("codex_tool_complete", { cellId: tc.cell_id, sequence: tc.sequence, ok: !!outcome.succeeded }),
				(err) => log.write("codex_rpc_error", { rpc: "CompleteToolCall", sequence: tc.sequence, error: String(err) }),
			);
		// Codex core: input that is not JSON fails the call (code-mode grpc_session/conversion.rs `tool_call`; the suffix is
		// JSON.parse's message, not serde_json's). A function tool takes an object or nothing (None becomes "{}"); anything
		// else fails the call.
		let args;
		try {
			args = input === undefined ? {} : JSON.parse(input);
		} catch (err) {
			return complete({ failed: { message: `code-mode tool invocation contains invalid JSON: ${err instanceof Error ? err.message : String(err)}` } });
		}
		if (typeof args !== "object" || args === null || Array.isArray(args)) return complete({ failed: { message: `tool \`${name}\` expects a JSON object for arguments` } });
		// C/D: the script's next call has arrived, so the call before it is shown as the pause; this one waits at the gate.
		if (unshown?.cellId === tc.cell_id) pauseNow();
		if (gated) queued++;
		const r = await dispatcher.call({ tool: name, args: args as JsonObject, origin: { tool: "exec", toolCallId: execCallIds.get(tc.execution_id), cellId: tc.cell_id } }).finally(() => {
			if (gated) queued--;
		});
		if (r.kind === "cancelled") return; // stopped at the gate (D replan or episode end): never ran, the host has dropped it
		if (r.kind === "refused") {
			stopCell(tc.cell_id);
			return complete({ failed: { message: r.message } });
		}
		const line = callLine(name, args, resultText(r.result), r.isError, tCap);
		if (!traces.has(tc.cell_id)) traces.set(tc.cell_id, []); // a ToolCall can arrive before ExecutionStarted
		traces.get(tc.cell_id)!.push({ seq: tc.sequence, line });
		// What pi codemode gives a script: structuredContent where the tool declares an outputSchema, else the text; an
		// error without structuredContent rejects with its text.
		let result: Msg;
		try {
			result = { succeeded: { output_json: Buffer.from(json(scriptValue(toolByName.get(name)!, r))) } };
		} catch (err) {
			result = { failed: { message: (err as Error).message } };
		}
		// A cell closed while its call ran has had its gate hold freed by render(); the host drops the completion.
		if (!gated || dispatcher.ended || closed.has(tc.cell_id)) return complete(result);
		const index = (callsPerCell.get(tc.cell_id) ?? 0) + 1;
		callsPerCell.set(tc.cell_id, index);
		// The gate stays held until the model continues. The call is shown as a pause at once when gathered calls already
		// wait, else when the script's next call arrives or with its result.
		unshown = { cellId: tc.cell_id, index, line, sequence: tc.sequence, seq: r.seq };
		await complete(result);
		if (queued > 0 && unshown?.cellId === tc.cell_id) pauseNow();
	}

	function pauseNow(): void {
		held = unshown!;
		unshown = undefined;
		log.write("codex_pause", { cellId: held.cellId, index: held.index, sequence: held.sequence, seq: held.seq });
		yieldActive();
	}

	/** The host's content items as pi content: text, and data-URL images; anything else is dropped and logged. */
	function contentItems(o: Msg): Content[] {
		const out: Content[] = [];
		for (const it of o.content_items as Msg[]) {
			const image = it.item === "image" ? /^data:([^;,]+);base64,(.*)$/s.exec(it.image.image_url) : null;
			if (it.item === "text") out.push(text(it.text.text ?? "")); // the host omits an empty text, as from text("")
			else if (image) out.push({ type: "image", mimeType: image[1], data: image[2] });
			else log.write("codex_item_dropped", { item: it.item });
		}
		return out;
	}

	/** Awaits an observation's outcome and absorbs every yield that is not a pause: no timer yield is ever requested and
	 *  B/E never pause, so it is yield_control(), and an internal Wait continues the script. */
	async function observe(first: Promise<Msg>, maxOutputTokens: number | undefined): Promise<Observed> {
		let outcome = await first;
		const items: Content[] = [];
		let ns = 0;
		for (;;) {
			items.push(...contentItems(outcome));
			ns += outcome.code_mode_host_duration_ns ?? 0;
			if (outcome.outcome !== "yielded" || held?.cellId === outcome.cell_id || dispatcher.ended) break;
			const waitId = randomUUID();
			active = { waitId, cellId: outcome.cell_id };
			log.write("codex_yield_absorbed", { cellId: outcome.cell_id, waitId, items: items.length });
			const r = await host.call("Wait", { cell_id: outcome.cell_id, wait_id: waitId, yield_time_ms: NO_YIELD_MS, max_output_tokens: maxOutputTokens });
			outcome = r[r.state];
		}
		active = undefined;
		return { outcome, items, ns };
	}

	/** One observation as core renders it (the header item with the summed host time, then the host's items), plus the
	 *  harness items: buffered notify() texts, C/D's pause, and E's trace once the script has ended. `toolCallId` is the
	 *  model call this result answers. */
	function render(o: Observed, toolCallId: string): Content[] {
		const kind: OutcomeKind = o.outcome.outcome;
		const cellId: string = o.outcome.cell_id;
		const out = [text(outputHeader(scriptStatus(kind, cellId, o.outcome.completed?.error_text ?? undefined), o.ns)), ...o.items];
		for (const n of notes.splice(0)) out.push(text(n));
		if (held?.cellId === cellId) {
			out.push(text(pauseText(held.index, held.line, "script")));
			held.restate = { toolCallId, text: fillWithCall(sys[`restate-${spec.condition}`], { CELL_ID: cellId, INDEX: held.index }, held.line) };
		}
		if (kind !== "yielded") {
			if (unshown?.cellId === cellId) {
				out.push(text(lastCallText(unshown.index, unshown.line, "script")));
				log.write("codex_last_call", { cellId, index: unshown.index });
				unshown = undefined;
			}
			live.delete(cellId);
			closed.add(cellId);
			const trace = traces.get(cellId);
			traces.delete(cellId);
			if (spec.condition === "E" && trace) {
				const t = text(traceText(trace.sort((a, b) => a.seq - b.seq).map((t) => t.line)));
				uncut.add(t);
				out.push(t);
			}
			if (gated) {
				if (held?.cellId === cellId) {
					log.write("codex_held_dropped", { cellId, index: held.index });
					held = undefined;
				}
				dispatcher.gate.cancel(cellId); // frees its hold and drops its waiting calls: they never run
			}
		}
		// chars: the text as reply() sends it (cut unless uncut), as Python's observation event counts it.
		const chars = out.reduce((n, c) => n + (c.type !== "text" ? 0 : uncut.has(c) ? c.text.length : cap(c.text, tCap).length), 0);
		log.write("codex_observation", { cellId, kind, errorText: o.outcome.completed?.error_text, items: out.length, chars, hostMs: Math.round(o.ns / 1e6) });
		return out;
	}

	/** D: exec while paused. The paused cell is terminated, so the call it is paused before and its remaining code never
	 *  run; render() closes it, which cancels its gate waiters. Returns its native terminated
	 *  rendering, ending in a blank line (pi joins text items with "\n") before the new script's result. */
	async function replan(h: Held, toolCallId: string, maxOutputTokens: number | undefined): Promise<Content[]> {
		held = undefined;
		log.write("replan", { toolCallId, cellId: h.cellId, index: h.index });
		const r = await host.call("Terminate", { cell_id: h.cellId, max_output_tokens: maxOutputTokens });
		const outcome = r[r.state];
		const out = render({ outcome, items: contentItems(outcome), ns: outcome.code_mode_host_duration_ns ?? 0 }, toolCallId);
		const last = out[out.length - 1];
		if (last.type === "text") last.text = last.text.endsWith("\n") ? last.text : `${last.text}\n`;
		else out.push(text("\n"));
		return out;
	}

	pi.registerTool({
		name: "exec",
		label: "exec",
		description: execDescription,
		// pi lists a tool in <tools> only with a snippet: the tag description's first line.
		promptSnippet: execDescription.slice(0, execDescription.indexOf("\n")),
		parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false } as any,
		executionMode: "sequential",
		async execute(toolCallId, params: { code: string }, signal) {
			const parsed = parseExecSource(params.code);
			if (!parsed.ok) return reply([text(parsed.error)], true);
			const onAbort = () => stopCell(active?.cellId);
			signal?.addEventListener("abort", onAbort);
			try {
				// Only D gets here with a held call: C blocks exec while paused, and B/E never hold one.
				const stopped = held ? await replan(held, toolCallId, parsed.max_output_tokens) : [];
				const executionId = randomUUID();
				execCallIds.set(executionId, toolCallId);
				active = { executionId };
				// The pragma's yield_time_ms is parsed (its errors stand) but not sent.
				log.write("codex_exec", { toolCallId, executionId, pragmaYieldTimeMs: parsed.yield_time_ms, maxOutputTokens: parsed.max_output_tokens, code: parsed.code });
				const outcome = host.execute(
					{ execution_id: executionId, tool_call_id: toolCallId, source: parsed.code, enabled_tools: hostTools, yield_time_ms: NO_YIELD_MS, max_output_tokens: parsed.max_output_tokens },
					(started) => {
						if (active?.executionId === executionId) active.cellId = started.cell_id;
						live.add(started.cell_id);
						if (!traces.has(started.cell_id)) traces.set(started.cell_id, []);
					},
				);
				const o = await observe(outcome, parsed.max_output_tokens);
				return reply([...stopped, ...render(o, toolCallId)], failed(o));
			} catch (err) {
				return fail("codex.exec", err);
			} finally {
				active = undefined;
				signal?.removeEventListener("abort", onAbort);
			}
		},
	});

	if (gated) {
		pi.registerTool({
			name: "wait",
			label: "wait",
			description: promptSections("codex/wait.md").description,
			promptSnippet: promptSections("codex/wait.md").description.split("\n")[0],
			parameters: waitToolParameters() as any,
			executionMode: "sequential",
			async execute(toolCallId, params: { cell_id: string; max_tokens?: number }, signal) {
				const cellId = String(params.cell_id);
				const onAbort = () => stopCell(active?.cellId);
				signal?.addEventListener("abort", onAbort);
				try {
					const waitId = randomUUID();
					const resume = held?.cellId === cellId ? held : undefined;
					active = { waitId, cellId };
					log.write("codex_wait", { toolCallId, cellId, waitId, resume: !!resume });
					const pending = host.call("Wait", { cell_id: cellId, wait_id: waitId, yield_time_ms: NO_YIELD_MS, max_output_tokens: params.max_tokens }).then((r) => r[r.state]);
					if (resume) {
						// Wait first keeps an observer attached while the script resumes; then the gate lets the next call run.
						held = undefined;
						dispatcher.gate.release();
						log.write("codex_resume", { cellId, index: resume.index });
					}
					const o = await observe(pending, params.max_tokens);
					return reply(render(o, toolCallId), failed(o));
				} catch (err) {
					return fail("codex.wait", err);
				} finally {
					active = undefined;
					signal?.removeEventListener("abort", onAbort);
				}
			},
		});
	}

	const session = installSession(pi, {
		spec,
		log,
		dispatcher,
		// PTC-Bench returns every failure as an `{"error": ...}` result, never as a tool error, so its runs state that instead.
		addendum: [fill(sys.interface, { FAILURE: sys[spec.benchmark === "ptc" ? "failure-ptc" : "failure"] }), sys[`protocol-${spec.condition}`]],
		expectedTools: gated ? ["exec", "wait"] : ["exec"],
		// C: while a call is held, only `wait` may run. D replans through exec and may submit while paused.
		isBlockPaused: spec.condition === "C" ? (toolName) => (held && (toolName === "exec" || toolName === "submit") ? fill(sys["blocked-C"], { CELL_ID: held.cellId }) : undefined) : undefined,
		pendingPause: gated ? () => held?.restate : undefined,
		// D: a `submit` while paused that a further user message follows terminates the paused cell, as a replan does;
		// the call it is paused before never runs and its outcome is not shown (an episode-ending submit leaves it to shutdown).
		onTurnEnd:
			spec.condition === "D"
				? async () => {
						if (!held) return;
						const h = held;
						held = undefined;
						log.write("stopped_at_submit", { cellId: h.cellId, index: h.index });
						await host.call("Terminate", { cell_id: h.cellId }).catch((err) => log.write("codex_rpc_error", { rpc: "Terminate", cellId: h.cellId, error: String(err) }));
						live.delete(h.cellId);
						closed.add(h.cellId);
						traces.delete(h.cellId);
						dispatcher.gate.cancel(h.cellId);
					}
				: undefined,
		adapter,
		async onShutdown() {
			for (const cellId of live) {
				await host.call("Terminate", { cell_id: cellId }).then(
					() => log.write("codex_terminated_on_shutdown", { cellId }),
					(err) => log.write("codex_rpc_error", { rpc: "Terminate", cellId, error: String(err) }),
				);
			}
			host.close();
		},
	});
}
