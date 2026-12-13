// Variant entry for conditions B–E on Unharnessed's Python code mode. The model has `ipython` (a persistent
// rlm.repl kernel, src/python/kernel.ts); the episode's tools (tools.ts toolSource: pi's read, bash, edit and write, or a
// benchmark's) exist only inside cells, as async functions taking keyword arguments (`await bash(command="...")`),
// which the kernel sends as `tool.call` host requests to the dispatcher. A call's reply is what pi's codemode gives a script (tools.ts scriptValue); a call that fails there reaches
// the cell as a host error, `RuntimeError(text)`, the way native host errors surface.
// - B: the cell's output, composed as ipython.rs does.
// - E: B plus the trace of the cell's tool calls.
// - C: the cell pauses after each tool call. The call's reply goes to the cell at once and the gate keeps the cell's next
//   call from running: when that call arrives, the cell is paused, showing the call before it, until continue_execution.
//   A cell that ends instead shows its last call with its end, so it never pauses after its last call (user decision
//   2026-12-10). ipython and submit are blocked while paused.
// - D: C, but ipython while paused replans: the paused cell is interrupted at the call it is paused before (its
//   namespace, with the shown call's result, survives), then the new code runs. submit is allowed; the cell is
//   interrupted at shutdown.
// In every condition, a tool call from a task of a cell that has finished is refused with a host error (finished-cell).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createDispatcher } from "../core/dispatcher.ts";
import { openLog } from "../core/log.ts";
import { callLine, cap, lastCallText, pauseText, resultText, traceText } from "../core/render.ts";
import { fill, fillWithCall, installSession, promptSections } from "../core/session.ts";
import { loadSpec } from "../core/spec.ts";
import { scriptDescription, scriptValue, toolSource } from "../core/tools.ts";
import { type Cell, type CellEnd, type CellOutput, type HostReply, Kernel, type KernelError } from "../python/kernel.ts";

const PYTHON = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".kernel", "Scripts", "python.exe");

type Call = { seq: number; tool: string; args: JsonObject; result: AgentToolResult<unknown>; isError: boolean };
/** What a waiting tool call returns next: a C/D pause after a call, or the end of the cell (C/D: with its last call). */
type Obs = { kind: "pause"; call: Call; i: number } | { kind: "end"; end: CellEnd; last?: { call: Call; i: number } };

/** ipython.rs format_execute_text: parts joined with "\n" even when the previous part ends in one. */
function compose(out: CellOutput, result?: string, error?: KernelError): string {
	let text = out.stdout;
	const add = (part: string) => (text += (text ? "\n" : "") + part);
	if (out.stderr) add(out.stderr);
	if (result !== undefined) add(result);
	if (error) add(error.traceback.join("\n"));
	if (out.background) add(`[background output (unattributed)]\n${out.background}`);
	return text;
}

/** D: a replanned cell's KeyboardInterrupt traceback keeps only the frames of the model's own cells: the frames of the
 *  tool function (its bootstrap cell calls `_unharnessed_rlm_module.host_request`) and of the rlm bridge are dropped. */
const ownFrames = (e: KernelError): KernelError => ({
	...e,
	traceback: e.traceback.filter((f) => !f.startsWith('  File "') || (f.startsWith('  File "<cell-') && !f.includes("_unharnessed_rlm_module."))),
});

/** A harness item (pause, E trace, the new cell after a replan) after the text before it, set off by a blank line. */
const after = (text: string, item: string) => (text ? `${text}\n\n${item}` : item);

/** The Python type of a JSON schema, as a cell passes or receives it. */
function pyType(s: any): string {
	if (!s || typeof s !== "object") return "object";
	const alternatives = s.anyOf ?? s.oneOf;
	if (alternatives) return alternatives.map(pyType).join(" | ");
	if (Array.isArray(s.type)) return s.type.map((type: string) => pyType({ ...s, type })).join(" | ");
	if (s.type === "array") return s.items ? `list[${pyType(s.items)}]` : "list";
	return ({ string: "str", number: "float", integer: "int", boolean: "bool", object: "dict", null: "None" } as Record<string, string>)[s.type] ?? "object";
}

/**
 * The "Functions in the REPL" list: each tool as a keyword-argument call with its description, its parameters (type,
 * whether optional, allowed values, default, description; the fields of object items nested), and what the call
 * returns under scriptValue's rule.
 */
function functionsText(tools: readonly ToolDefinition<any, any>[]): string {
	const params = (s: any, indent: string): string[] =>
		Object.entries<any>(s.properties ?? {}).flatMap(([name, p]) => {
			const item = p.type === "array" ? p.items : p;
			const notes = [
				`\`${pyType(p)}\``,
				...(s.required?.includes(name) ? [] : ["optional"]),
				...(p.enum ? [`one of ${p.enum.map((v: unknown) => `\`${JSON.stringify(v)}\``).join(", ")}`] : []),
				...(p.default !== undefined ? [`default \`${JSON.stringify(p.default)}\``] : []),
			];
			const head = `${indent}- \`${name}\` (${notes.join(", ")})${p.description ? `: ${p.description}` : ""}`;
			return [head, ...(item?.type === "object" && item.properties ? params(item, `${indent}  `) : [])];
		});
	const keys = (s: any) =>
		Object.entries<any>(s.properties)
			.map(([k, p]) => `\`${k}\`${p.const !== undefined ? ` (\`${JSON.stringify(p.const)}\`)` : p.description ? ` (${p.description})` : ""}`)
			.join(", ");
	const returns = (s: any) =>
		s === undefined
			? "the tool's text output, a `str`"
			: (s.anyOf ?? [s]).map((a: any) => (a.type === "object" ? `a \`dict\` with keys ${keys(a)}` : `a \`${pyType(a)}\``)).join(", or ");
	return tools
		.map((t) =>
			[
				`- \`await ${t.name}(${Object.keys(t.parameters.properties).map((k) => `${k}=...`).join(", ")})\`: ${scriptDescription(t)}`,
				...params(t.parameters, "  "),
				`  - Returns ${returns(t.outputSchema)}.`,
			].join("\n"),
		)
		.join("\n");
}

export default async function python(pi: ExtensionAPI): Promise<void> {
	const spec = loadSpec();
	const cond = spec.condition;
	if (spec.variant !== "python" || !(cond === "B" || cond === "C" || cond === "D" || cond === "E")) throw new Error(`python entry cannot run ${spec.variant}-${cond}`);
	const log = openLog(spec.logDir);
	const { tools, adapter } = await toolSource(spec, log);
	// Each tool becomes `async def <name>(**kwargs)` in the kernel.
	const bad = tools.filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.name)).map((t) => t.name);
	if (bad.length) throw new Error(`tool names that are not Python identifiers: ${bad.join(", ")}`);
	const dispatcher = createDispatcher(spec, log, tools);
	const gated = cond === "C" || cond === "D";
	const system = promptSections("python/system.md");
	const texts = promptSections("python/tools.md");
	const tCap = spec.limits.tCap;

	let block: { cell: Cell; calls: Call[]; stopped?: boolean } | undefined; // the cell the model started and has not yet seen end
	// C/D: the paused cell, its next call waiting at the gate; `restate` is set once the pause is shown (the tool call whose
	// result showed it, and the text restating it).
	let held: { cellId: string; restate?: { toolCallId: string; text: string } } | undefined;
	// C/D: the running cell's last call, run and replied to but not yet shown: shown as a pause when the cell's next call
	// arrives, or with the cell's end. `queued`: the running cell's calls that have arrived and not yet returned.
	let unshown: { call: Call; i: number } | undefined;
	let queued = 0;
	let toolCallId: string | undefined; // the model tool call now waiting on the cell
	const queue: Obs[] = [];
	let wake: (() => void) | undefined;
	const push = (o: Obs) => {
		queue.push(o);
		wake?.();
	};

	const kernel = await Kernel.start(
		PYTHON,
		dispatcher.tools.map((t) => t.name),
		{
			hostRequest: (rid, data, cell) =>
				void onHostRequest(rid, data, cell).catch((err) => {
					log.write("hook_error", { hook: "host_request", error: err instanceof Error ? err.stack : String(err) });
					dispatcher.end("harness_error", "host request handler failed");
				}),
			diagnostic: (text) => log.write("kernel_diagnostic", { text }),
			exited: (code) => {
				log.write("kernel_exit", { code });
				dispatcher.end("harness_error", `kernel exited with code ${code}`);
			},
		},
	);
	log.write("kernel_ready", { pid: kernel.pid, python: kernel.python, cwd: kernel.cwd });

	const result = (text: string, isError: boolean) => ({ content: [{ type: "text" as const, text }], details: {}, isError, terminate: session.isFinal() });
	const aborted = () => result("Tool execution aborted", true); // Unharnessed's text for an aborted run (here, the wall clock)

	function send(rid: string, reply: HostReply): void {
		kernel.reply(rid, reply);
		log.write("host_reply", { rid, status: reply.status });
	}

	async function onHostRequest(rid: string, data: Record<string, unknown>, cell: Cell | undefined): Promise<void> {
		if (data.type !== "tool.call") return send(rid, { status: "error", error: `host request type "${String(data.type)}" is not available in this session` });
		const tool = data.tool as string;
		const args = data.args as JsonObject;
		log.write("host_request", { rid, cell: cell?.n, tool });
		// Only the model's running cell may call the tools. A task left behind by a finished cell (`data.cell` is the cell
		// whose task made the call) gets a host error and never reaches the dispatcher.
		if (!block || block.cell.finished || data.cell !== block.cell.id) {
			log.write("finished_cell_call_refused", { rid, cellId: data.cell, tool, args });
			return send(rid, { status: "error", error: texts["finished-cell"] });
		}
		const own = block;
		if (own.stopped) {
			// D: the replanned cell caught the interrupt and called again. It is interrupted again; the call never runs.
			log.write("stopped_cell_call_interrupted", { rid, tool, args });
			return kernel.interrupt(own.cell.id);
		}
		// C/D: the cell's next call has arrived, so the call before it is shown as the pause; this one waits at the gate.
		if (unshown) pauseNow(own.cell);
		// toolCallId is the model call waiting when the request arrived; in C/D a gathered call runs later, after the
		// `resume` logged by the continue_execution call that released it.
		if (gated) queued++;
		const r = await dispatcher.call({ tool, args, origin: { tool: "ipython", toolCallId, cellId: own.cell.id } }).finally(() => {
			if (gated) queued--;
		});
		if (r.kind !== "done" || dispatcher.ended) {
			// The episode is over (submit, a limit) or a replan cancelled the call at the gate. No reply: the model's cell
			// is interrupted at this await, so its tool call returns and nothing after it runs.
			if (dispatcher.ended && !own.cell.finished) kernel.interrupt(own.cell.id);
			return;
		}
		const call: Call = { seq: r.seq, tool, args, result: r.result, isError: r.isError };
		own.calls.push(call);
		let reply: HostReply;
		try {
			reply = { status: "ok", result: scriptValue(dispatcher.tools.find((t) => t.name === tool) ?? { name: tool }, r) };
		} catch (err) {
			reply = { status: "error", error: err instanceof Error ? err.message : String(err) };
		}
		send(rid, reply);
		// C/D: the gate stays held until the model continues. The call is shown as a pause at once when gathered calls
		// already wait, else when the cell's next call arrives or with its end.
		if (gated && !own.cell.finished) {
			unshown = { call, i: own.calls.length };
			if (queued > 0) pauseNow(own.cell);
			return;
		}
		dispatcher.gate.release(); // C/D: a call whose cell ended while it ran is not paused. B/E: a no-op.
	}

	function pauseNow(cell: Cell): void {
		const u = unshown!;
		unshown = undefined;
		held = { cellId: cell.id };
		log.write("pause", { cell: cell.n, i: u.i, seq: u.call.seq });
		push({ kind: "pause", ...u });
	}

	function next(signal: AbortSignal | undefined): Promise<Obs | undefined> {
		if (queue.length) return Promise.resolve(queue.shift());
		return new Promise((ok) => {
			const abort = () => {
				wake = undefined;
				ok(undefined);
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			wake = () => {
				signal?.removeEventListener("abort", abort);
				wake = undefined;
				ok(queue.shift());
			};
		});
	}

	/** Waits for the cell's next pause or its end and renders it for tool call `id`; undefined when the run is aborted. */
	async function observe(id: string, signal: AbortSignal | undefined): Promise<{ text: string; isError: boolean } | undefined> {
		toolCallId = id;
		const b = block!;
		const o = await next(signal);
		if (!o) {
			// Run aborted (wall clock): Unharnessed interrupts the cell and the tool result is a fixed text.
			kernel.interrupt(b.cell.id);
			log.write("observation", { kind: "aborted", cell: b.cell.n, toolCallId: id });
			return undefined;
		}
		const error = o.kind === "end" && o.end.status === "error" ? (b.stopped && o.end.error ? ownFrames(o.end.error) : o.end.error) : undefined;
		const out = o.kind === "pause" ? compose(b.cell.take()) : compose(b.cell.take(), o.end.result, error);
		if (out.includes("[sandbox]")) log.write("sandbox_block", { cell: b.cell.n, toolCallId: id, lines: out.split("\n").filter((l) => l.includes("[sandbox]")) });
		let text = cap(out, tCap);
		let isError = false;
		if (o.kind === "pause") {
			const { tool, args, result: r, isError: failed } = o.call;
			const line = callLine(tool, args, resultText(r), failed, tCap);
			text = after(text, pauseText(o.i, line, "cell"));
			if (held) held.restate = { toolCallId: id, text: fillWithCall(texts[`restate-${cond}`], { INDEX: o.i }, line) };
		} else {
			isError = o.end.status === "error";
			if (o.last) {
				const { tool, args, result: r, isError: failed } = o.last.call;
				text = after(text, lastCallText(o.last.i, callLine(tool, args, resultText(r), failed, tCap), "cell"));
			}
			if (cond === "E") text = after(text, traceText([...b.calls].sort((x, y) => x.seq - y.seq).map((c) => callLine(c.tool, c.args, resultText(c.result), c.isError, tCap))));
			block = undefined;
		}
		log.write("observation", { kind: o.kind, cell: b.cell.n, toolCallId: id, isError, chars: text.length, ...(o.kind === "pause" ? { seq: o.call.seq } : { status: o.end.status, ename: o.end.error?.ename }) });
		return { text, isError };
	}

	pi.registerTool({
		name: "ipython",
		label: "ipython",
		description: texts.ipython,
		promptSnippet: texts.ipython.split("\n")[0],
		parameters: { type: "object", required: ["code"], properties: { code: { type: "string", description: "Python code to run." } } } as any,
		executionMode: "sequential",
		async execute(id, params: { code: string }, signal) {
			// D: a cell is paused, so this is a replan. The paused cell is interrupted at the call it is paused before (a
			// KeyboardInterrupt; its namespace survives), the gate cancels its waiting calls, and its end is collected
			// before the new code runs. The interrupt is written before the gate cancels, so none of them runs.
			let stopped: { text: string; isError: boolean } | undefined;
			if (held) {
				const b = block!;
				log.write("replan", { cell: b.cell.n, cellId: held.cellId, toolCallId: id });
				held = undefined;
				b.stopped = true;
				kernel.interrupt(b.cell.id);
				dispatcher.gate.cancel(b.cell.id);
				stopped = await observe(id, signal);
				if (!stopped) return aborted();
			}
			const cell = kernel.execute(params.code);
			block = { cell, calls: [] };
			log.write("cell_start", { cell: cell.n, cellId: cell.id, toolCallId: id, code: params.code });
			void cell.done.then((end) => {
				// C/D: a last call not yet shown is shown with the end, and the gate it held is released.
				const last = unshown;
				unshown = undefined;
				if (last) dispatcher.gate.release();
				log.write("cell_end", { cell: cell.n, status: end.status, ename: end.error?.ename, lastCall: last?.i });
				push({ kind: "end", end, last });
			});
			const o = await observe(id, signal);
			if (!o) return aborted();
			// D: the two cells are labelled, so the stopped cell's KeyboardInterrupt is not read as the new cell's.
			return result(stopped ? `${texts["replan-stopped"]}\n${stopped.text}\n\n${texts["replan-new"]}\n${o.text}` : o.text, o.isError);
		},
	});

	if (gated) {
		pi.registerTool({
			name: "continue_execution",
			label: "continue_execution",
			description: texts.continue_execution,
			promptSnippet: texts.continue_execution.split("\n")[0],
			parameters: { type: "object", properties: {} } as any,
			executionMode: "sequential",
			async execute(id, _params, signal) {
				if (!held) return result(texts["not-paused"], true);
				const h = held;
				held = undefined;
				log.write("resume", { cellId: h.cellId, toolCallId: id });
				dispatcher.gate.release(); // the paused cell's next call runs
				const o = await observe(id, signal);
				return o ? result(o.text, o.isError) : aborted();
			},
		});
	}

	const session = installSession(pi, {
		spec,
		log,
		dispatcher,
		// PTC-Bench returns every failure as an `{"error": ...}` result, never as a tool error, so its runs state that instead.
		addendum: [fill(system.interface, { FUNCTIONS: functionsText(dispatcher.tools), FAILURE: system[spec.benchmark === "ptc" ? "failure-ptc" : "failure"] }), system[`protocol-${cond}`]],
		expectedTools: gated ? ["ipython", "continue_execution"] : ["ipython"],
		isBlockPaused: cond === "C" ? (name) => (held && (name === "ipython" || name === "submit") ? texts["paused-C"] : undefined) : undefined,
		pendingPause: gated ? () => held?.restate : undefined,
		// D: a `submit` while paused that a further user message follows stops the paused cell, as a replan does, and
		// drops its end unseen (an episode-ending submit leaves it to shutdown).
		onTurnEnd:
			cond === "D"
				? async () => {
						if (!held) return;
						const b = block!;
						log.write("stopped_at_submit", { cell: b.cell.n, cellId: held.cellId });
						held = undefined;
						b.stopped = true;
						kernel.interrupt(b.cell.id);
						dispatcher.gate.cancel(b.cell.id);
						await b.cell.done; // its end is queued by the handler registered at cell start, which runs first
						queue.length = 0;
						block = undefined;
					}
				: undefined,
		adapter,
		onShutdown: async () => {
			// A cell still running (D: submit while paused; any condition: the wall clock) is interrupted, then shut down.
			if (block && !block.cell.finished) kernel.interrupt(block.cell.id);
			await kernel.shutdown();
			log.write("kernel_shutdown", { pid: kernel.pid });
		},
	});
}
