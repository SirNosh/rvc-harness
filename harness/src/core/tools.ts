// The episode's tools (toolSource). Benchmark runs get the benchmark's tools from its adapter (mcp.ts).
// Coding runs get pi's default coding tools (read, bash, edit, write), built from pi's own definitions so names, descriptions,
// schemas and truncation are pi's. The options match what pi core passes with this study's settings.json, where
// images.autoResize, shellCommandPrefix and shellPath are unset (agent-session.ts _buildRuntime). The one
// additions are bash's spawnHook, which reduces the child environment to an allowlist plus PI_*, and
// exposeSessionEnvironment: false (user decision, prompt review 2026-12-09).
import {
	type AgentToolResult,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Log } from "./log.ts";
import { type Adapter, connectAdapter } from "./mcp.ts";
import { resultText } from "./render.ts";
import type { EpisodeSpec } from "./spec.ts";

/** Windows and Git Bash essentials. Matched case-insensitively (Windows spells PATH as `Path`). */
const ENV_ALLOW = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS"]);

function minimalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	// PI_CODING_AGENT_DIR is dropped: it names agent-dir/, which holds provider credentials (auth.json).
	return Object.fromEntries(Object.entries(env).filter(([k]) => ENV_ALLOW.has(k.toUpperCase()) || (k.startsWith("PI_") && k !== "PI_CODING_AGENT_DIR")));
}

/** read, bash, edit, write: pi's default tools, in pi's default order. */
export function codingTools(cwd: string): ToolDefinition<any, any>[] {
	return [
		createReadToolDefinition(cwd),
		// exposeSessionEnvironment off: no PI_SESSION_FILE etc. (it points into this run's logs), and pi drops its PI_* rule.
		createBashToolDefinition(cwd, { exposeSessionEnvironment: false, spawnHook: (c) => ({ ...c, env: minimalEnv(c.env) }) }),
		createEditToolDefinition(cwd),
		createWriteToolDefinition(cwd),
	];
}

/** The episode's tools: pi's coding tools on the fixture, or the benchmark's, served by its adapter (which also grades). */
export async function toolSource(spec: EpisodeSpec, log: Log): Promise<{ tools: ToolDefinition<any, any>[]; adapter?: Adapter }> {
	if (spec.benchmark === "coding") return { tools: codingTools(spec.workspace) };
	// wsl.exe needs only the Windows essentials; without WSLENV none of them reaches the adapter.
	const adapter = await connectAdapter(spec, log, minimalEnv(process.env) as Record<string, string>);
	return { tools: adapter.tools, adapter };
}

/**
 * Sentences of pi's descriptions that are false for a call from a script (B–E), where `read` and `bash` resolve to
 * their structuredContent (scriptValue): an image comes back as data, not as an attachment, and bash's `output` is
 * pi's STRUCTURED_OUTPUT_MAX_BYTES (1 MiB) head-and-tail read of the full output (bash.ts, output-accumulator.ts
 * readFullOutput), not the 2000-line/50KB tail, with the exit code beside it. Python and Codex both describe the tools
 * with this, so the two code modes state the same facts. A/F keep pi's descriptions unchanged.
 */
const SCRIPT_TEXT: Record<string, [pi: string, script: string]> = {
	read: ["Images are sent as attachments.", "Images are returned as base64 data with their MIME type."],
	bash: [
		"Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file.",
		"Returns the combined stdout and stderr and the exit code; a non-zero exit code is not an error. Output longer than 1MB is cut to its first and last 512KB, and the full output is then saved to a temp file.",
	],
};

/** A tool's description as a script sees it: pi's text with the sentences of SCRIPT_TEXT replaced. */
export function scriptDescription(def: Pick<ToolDefinition, "name" | "description">): string {
	const swap = SCRIPT_TEXT[def.name];
	if (!swap) return def.description;
	if (!def.description.includes(swap[0])) throw new Error(`pi's ${def.name} description changed; update SCRIPT_TEXT`);
	return def.description.replace(swap[0], swap[1]);
}

/**
 * What a script receives for a call, as pi codemode's toScriptValue (extensions/codemode/execute.ts:509-520):
 * structuredContent when the tool declares an outputSchema (also on error results that carry it, such as a bash
 * non-zero exit), otherwise the text; an error without structuredContent throws its text.
 */
export function scriptValue(def: Pick<ToolDefinition, "name" | "outputSchema">, outcome: { result: AgentToolResult<unknown>; isError: boolean }): unknown {
	if (def.outputSchema && outcome.result.structuredContent !== undefined) return outcome.result.structuredContent;
	const text = resultText(outcome.result);
	if (outcome.isError) throw new Error(text || `Tool "${def.name}" failed`);
	return text;
}
