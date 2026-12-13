// The single route to the episode's tools (tools.ts toolSource: pi's coding tools or a benchmark's). Every tool call
// from every variant comes through call(): DTC's registered tools, Codex nested tool calls and Python host requests. Bridges call it directly, not via
// ctx.executeTool, because code cells outlive their tool call (pi_internals 1.4). This log is the source of truth.
import { type AgentTool, runToolCall } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Log } from "./log.ts";
import { endedText, resultText } from "./render.ts";
import type { EpisodeSpec } from "./spec.ts";

/** Who made the call. `cellId` is set by code-mode bridges and keys the C/D gate. */
export interface Origin {
	tool: string;
	toolCallId?: string;
	cellId?: string;
}

export interface CallRequest {
	/** Name of one of the dispatcher's tools. */
	tool: string;
	/** Parsed JSON, as a model's tool call carries it; pi prepares and validates it against the tool's schema. */
	args: JsonObject;
	origin: Origin;
	/** The caller's abort signal (pi's, for a model-issued call). Combined with the episode's own signal. */
	signal?: AbortSignal;
}

export type CallResult =
	/** The tool ran. `result` is exactly pi's result; `isError` is pi's verdict (thrown errors and invalid arguments included). */
	| { kind: "done"; seq: number; result: AgentToolResult<unknown>; isError: boolean }
	/** The episode had ended or this call would exceed the budget; the tool was not called. */
	| { kind: "refused"; message: string }
	/** C/D: the call was waiting at the gate when its cell was stopped or the episode ended; it never ran. */
	| { kind: "cancelled" };

export type EndReason = "submit" | "max_tool_calls" | "max_turns" | "wall_clock" | "no_tool_call" | "model_error" | "harness_error" | "aborted";

/**
 * C/D serialization: a gated call (condition C or D, origin with cellId) acquires the gate inside call()
 * and holds it after returning. The bridge calls release() once the model has resumed after that call's pause,
 * so call k+1 cannot run before the model has seen call k. cancel(cellId) drops that cell's waiters (and its hold).
 * Outside C/D every method is a no-op and acquire() resolves at once.
 */
export interface Gate {
	acquire(cellId: string): Promise<boolean>;
	release(): void;
	cancel(cellId: string): void;
}

export interface Dispatcher {
	readonly gate: Gate;
	/** The definitions call() runs (toolSource()); scripts use them with scriptValue(). */
	readonly tools: readonly ToolDefinition<any, any>[];
	call(req: CallRequest): Promise<CallResult>;
	/** Ends the episode; the first reason wins. Aborts running calls, refuses later ones and cancels gate waiters. */
	end(reason: EndReason, detail?: string): void;
	readonly ended: EndReason | null;
	readonly toolCalls: number;
	/** pi's context for the tools (cwd, session, model, thinking level for PI_*); installSession binds it at session_start. */
	bind(ctx: ExtensionContext): void;
}

export function createDispatcher(spec: EpisodeSpec, log: Log, tools: ToolDefinition<any, any>[]): Dispatcher {
	const gated = spec.condition === "C" || spec.condition === "D";
	const gate = gated ? fifoGate() : { acquire: async () => true, release() {}, cancel() {}, cancelAll() {} };
	const episode = new AbortController();
	let ctx: ExtensionContext | undefined;
	let ended: EndReason | null = null;
	let toolCalls = 0;

	// What pi's wrapToolDefinition does, with the bound context. The built-in tools read only ctx.cwd,
	// ctx.sessionManager, ctx.model and ctx.thinkingLevel, which a session context carries as live getters.
	const agentTools: AgentTool<any>[] = tools.map((def) => ({
		name: def.name,
		label: def.label,
		description: def.description,
		parameters: def.parameters,
		outputSchema: def.outputSchema,
		prepareArguments: def.prepareArguments,
		executionMode: def.executionMode,
		execute: (id, params, signal, onUpdate) => def.execute(id, params, signal, onUpdate, ctx as ExtensionToolContext),
	}));

	const end = (reason: EndReason, detail?: string) => {
		if (ended) return;
		ended = reason;
		gate.cancelAll();
		episode.abort();
		log.write("episode_ended", { reason, detail, toolCalls });
	};

	return {
		gate,
		tools,
		end,
		get ended() {
			return ended;
		},
		get toolCalls() {
			return toolCalls;
		},
		bind(c) {
			ctx = c;
		},
		async call({ tool, args, origin, signal }) {
			const refuse = (reason: EndReason): CallResult => {
				const message = endedText(reason);
				log.write("tool_call_refused", { origin, name: tool, args, message });
				return { kind: "refused", message };
			};
			// Checked before acquiring too, so a refused call never holds the gate.
			if (ended) return refuse(ended);
			if (origin.cellId !== undefined && !(await gate.acquire(origin.cellId))) {
				log.write("tool_call_cancelled", { origin, name: tool, args });
				return { kind: "cancelled" };
			}
			if (!ended && spec.limits.maxToolCalls !== null && toolCalls >= spec.limits.maxToolCalls) end("max_tool_calls"); // end() also frees the gate
			if (ended) return refuse(ended);
			const seq = ++toolCalls;
			const started = Date.now();
			// pi's own pipeline: argument preparation, schema validation, execution; thrown errors become isError.
			// assistantMessage and context are read only by beforeToolCall/afterToolCall (agent-loop.ts prepareToolCall,
			// finalizeExecutedToolCall), which are not passed: pi's hooks already ran for the model-issued call.
			const outcome = await runToolCall(
				{ type: "toolCall", id: origin.toolCallId ?? `call-${seq}`, name: tool, arguments: args },
				{
					tools: agentTools,
					assistantMessage: undefined as never,
					context: { messages: [] },
					signal: signal ? AbortSignal.any([signal, episode.signal]) : episode.signal,
				},
			);
			log.write("tool_call", { seq, origin, name: tool, args, isError: outcome.isError, text: resultText(outcome.result), ms: Date.now() - started });
			return { kind: "done", seq, result: outcome.result, isError: outcome.isError };
		},
	};
}

function fifoGate(): Gate & { cancelAll(): void } {
	let holder: string | null = null;
	const waiting: { cellId: string; resolve: (acquired: boolean) => void }[] = [];
	const next = () => {
		holder = null;
		const w = waiting.shift();
		if (w) {
			holder = w.cellId;
			w.resolve(true);
		}
	};
	return {
		acquire(cellId) {
			if (holder === null) {
				holder = cellId;
				return Promise.resolve(true);
			}
			return new Promise((resolve) => waiting.push({ cellId, resolve }));
		},
		release: next,
		cancel(cellId) {
			for (const w of waiting.filter((x) => x.cellId === cellId)) {
				waiting.splice(waiting.indexOf(w), 1);
				w.resolve(false);
			}
			if (holder === cellId) next();
		},
		cancelAll() {
			for (const w of waiting.splice(0)) w.resolve(false);
			holder = null;
		},
	};
}
