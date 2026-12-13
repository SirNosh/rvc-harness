// A local OpenAI-compatible chat.completions SSE server that plays a fixed policy per configuration.
// Used instead of pi's faux provider, which skips before_provider_request. One server per episode (run-episode
// starts it in-process), so its state is per episode. Every request is checked: stream, parallel_tool_calls:false,
// the configuration's exact tool set, and a system text identical to the first request's. pi's compaction summary
// requests are recognised by their system text and get a canned summary; they take no policy step and are not checked.
// To add a configuration: write a Policy (see policies/dtc.ts), add it to `policies` below, and add a model id
// with the same name to agent-dir/models.json.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { codexPolicies } from "./policies/codex.ts";
import { dtcPolicies } from "./policies/dtc.ts";
import { pythonPolicies } from "./policies/python.ts";

/** What the model sees since its previous reply. */
export interface Obs {
	/** Texts of the tool results answering the previous reply, in order. */
	results: string[];
	/** Text of a trailing user message (the task instruction, or a C/D pause restatement), else null. */
	user: string | null;
	/** Every message after the system prompt, in order; a compacted request starts with pi's summary message. */
	messages: { role: string; text: string }[];
	/** The request's system text. */
	system: string;
	/** Index of the reply being produced (= policy requests answered so far; a compacted request holds fewer replies). */
	step: number;
	/** Per-episode scratch memory shared by the steps. */
	mem: Record<string, any>;
}

/** One reply: a single tool call, several (to test the one-call gate), text only, or an HTTP 400 error with this message. */
export type Reply = { call: [name: string, args: Record<string, unknown>] } | { calls: [name: string, args: Record<string, unknown>][] } | { text: string } | { error: string };

/** A step asserts on what it observed (throw to fail the episode) and returns the reply. */
export type Step = (obs: Obs) => Reply;

export interface Policy {
	/** Default task for scripted runs of this configuration (run-episode uses it unless overridden). */
	task: string;
	/** Exactly the tools every request must declare, `submit` included. */
	expectedTools: string[];
	/** Reasoning text streamed with every reply; pi records it as a thinking block. */
	thinking?: string;
	steps: Step[];
}

/** Policy per scripted model id (= configuration). */
export const policies: Record<string, Policy> = { ...dtcPolicies, ...pythonPolicies, ...codexPolicies };

export interface ScriptedServer {
	/** Assertion failures seen so far; non-empty means the episode is a harness error. */
	failures: string[];
	close(): Promise<void>;
}

/** pi's summarizer system prompt (core/compaction/utils.ts SUMMARIZATION_SYSTEM_PROMPT), sent with every summary request. */
const SUMMARIZER = "You are a context summarization assistant.";

const text = (c: unknown): string => (typeof c === "string" ? c : ((c ?? []) as { text?: string }[]).map((p) => p.text ?? "").join(""));

/** Starts the server on 127.0.0.1:port; every request and failure is appended to logPath. */
export function startScriptedServer(port: number, logPath: string): Promise<ScriptedServer> {
	const failures: string[] = [];
	const mem: Record<string, any> = {};
	let systemSha: string | undefined;
	let prevSent = ""; // the previous policy request, for the simulated prefix cache
	let steps = 0;
	let summaries = 0;
	let n = 0;
	const log = (data: Record<string, unknown>) => appendFileSync(logPath, `${JSON.stringify({ t: new Date().toISOString(), ...data })}\n`);

	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", () => {
			const seq = ++n;
			try {
				if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) throw new Error(`unexpected request ${req.method} ${req.url}`);
				const body = JSON.parse(raw);
				const policy = policies[body.model];
				if (!policy) throw new Error(`no policy for model ${body.model}`);
				const messages = body.messages as { role: string; content: unknown }[];
				const system = text(messages[0]?.content);
				const sent = JSON.stringify(body.tools ?? []) + JSON.stringify(messages);
				let reply: Reply;
				let entry: Record<string, unknown>; // logged with the usage
				let cached = 0;
				if (system.startsWith(SUMMARIZER)) {
					// pi sends summaries with cacheRetention "none": no cache read, and the conversation's cache is left as it was.
					reply = { text: `Scripted summary ${++summaries}.` };
					entry = { n: seq, model: body.model, summary: summaries, reply };
				} else {
					const tools = ((body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name).sort();
					const sha = createHash("sha256").update(system).digest("hex");
					systemSha ??= sha;
					const problems = [
						body.stream !== true && "stream is not true",
						body.parallel_tool_calls !== false && `parallel_tool_calls is ${JSON.stringify(body.parallel_tool_calls)}, expected false`,
						!["system", "developer"].includes(messages[0]?.role) && "first message is not the system prompt",
						sha !== systemSha && `system text changed: ${sha} != ${systemSha}`,
						tools.join(",") !== [...policy.expectedTools].sort().join(",") && `tools [${tools}] != [${policy.expectedTools}]`,
					].filter(Boolean);
					if (problems.length) throw new Error(problems.join("; "));

					const lastAssistant = messages.map((m) => m.role).lastIndexOf("assistant");
					const tail = messages.slice(lastAssistant + 1);
					const step = steps;
					const obs: Obs = {
						results: tail.filter((m) => m.role === "tool").map((m) => text(m.content)),
						user: tail.filter((m) => m.role === "user").map((m) => text(m.content)).at(-1) ?? null,
						messages: messages.slice(1).map((m) => ({ role: m.role, text: text(m.content) })),
						system,
						step,
						mem,
					};
					if (step >= policy.steps.length) throw new Error(`policy ${body.model} has no step ${step}`);
					reply = policy.steps[step](obs);
					steps++;
					// A prefix cache: the leading characters this request shares with the previous one count as cached.
					while (cached < prevSent.length && prevSent[cached] === sent[cached]) cached++;
					cached = Math.floor(cached / 4);
					prevSent = sent;
					entry = { n: seq, model: body.model, step, obs: { results: obs.results.map((r) => r.slice(0, 300)), user: obs.user?.slice(0, 300) }, reply, systemSha: sha };
				}

				if ("error" in reply) {
					log(entry);
					res.writeHead(400, { "content-type": "application/json" });
					return void res.end(JSON.stringify({ error: { message: reply.error, type: "invalid_request_error" } }));
				}
				const calls = "call" in reply ? [reply.call] : "calls" in reply ? reply.calls : [];
				const outChars = "text" in reply ? reply.text.length : JSON.stringify(calls).length;
				// Reasoning is a fixed 16 tokens.
				const usage = {
					prompt_tokens: Math.ceil(sent.length / 4),
					completion_tokens: Math.ceil(outChars / 4) + 16,
					total_tokens: 0,
					prompt_tokens_details: { cached_tokens: cached },
					completion_tokens_details: { reasoning_tokens: 16 },
				};
				usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
				log({ ...entry, usage });
				const thinking = system.startsWith(SUMMARIZER) ? undefined : policy.thinking;

				streamReply(res, seq, body.model, "text" in reply ? reply.text : "", calls, usage, thinking);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				failures.push(`request ${seq}: ${message}`);
				log({ n: seq, failure: message });
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: `scripted assertion: ${message}`, type: "invalid_request_error" } }));
			}
		});
	});

	return listen(server, port, failures);
}

/**
 * Relay mode (provider `relay`): a person or an agent plays the model, through the files of
 * benchmarks/explore/relay_show.py and relay_reply.py. Request n is saved as <dir>/req/<n>.json (the provider payload);
 * the server then waits for <dir>/resp/<n>.json, holding {"tool": "<name>", "args": {...}} or {"text": "..."}, and
 * streams it back as the assistant message. Usage is reported as zero.
 */
export function startRelayServer(port: number, dir: string): Promise<ScriptedServer> {
	mkdirSync(join(dir, "req"), { recursive: true });
	mkdirSync(join(dir, "resp"), { recursive: true });
	let n = 0;
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (d) => (raw += d));
		req.on("end", async () => {
			const seq = ++n;
			const file = `${String(seq).padStart(4, "0")}.json`;
			const body = JSON.parse(raw);
			writeFileSync(join(dir, "req", file), JSON.stringify(body));
			const resp = join(dir, "resp", file);
			while (!existsSync(resp)) await new Promise((ok) => setTimeout(ok, 500));
			await new Promise((ok) => setTimeout(ok, 200)); // let the writer finish
			const r = JSON.parse(readFileSync(resp, "utf8")) as { tool?: string; args?: Record<string, unknown>; text?: string };
			const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
			streamReply(res, seq, body.model, r.text ?? "", r.tool ? [[r.tool, r.args ?? {}]] : [], usage);
		});
	});
	return listen(server, port, []);
}

/** One chat.completions SSE stream: the text (and reasoning), each tool call, the finish reason, then the usage. */
function streamReply(res: http.ServerResponse, seq: number, model: string, content: string, calls: [string, Record<string, unknown>][], usage: Record<string, unknown>, thinking?: string): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const base = { id: `chatcmpl-scripted-${seq}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
	const send = (choices: unknown[], extra: Record<string, unknown> = {}) => res.write(`data: ${JSON.stringify({ ...base, choices, ...extra })}\n\n`);
	send([{ index: 0, delta: { role: "assistant", ...(thinking ? { reasoning_content: thinking } : {}), content }, finish_reason: null }]);
	calls.forEach(([name, args], i) => {
		send([{ index: 0, delta: { tool_calls: [{ index: i, id: `call_${seq}_${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }]);
	});
	send([{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }]);
	send([], { usage });
	res.end("data: [DONE]\n\n");
}

function listen(server: http.Server, port: number, failures: string[]): Promise<ScriptedServer> {
	return new Promise((ok, fail) => {
		server.once("error", fail);
		server.listen(port, "127.0.0.1", () =>
			ok({
				failures,
				close: () => new Promise<void>((done) => server.close(() => done())),
			}),
		);
	});
}
