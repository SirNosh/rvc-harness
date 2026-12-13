// The episode spec: everything an extension entry needs, read from RVC_EPISODE when the extension loads.
// pi flags arrive only at session_start, which is too late to decide which tools to register (pi_internals 1.1).
import { readFileSync } from "node:fs";

export type Variant = "dtc" | "codex" | "python";
export type Condition = "A" | "F" | "B" | "C" | "D" | "E";
/** `coding`: pi's read, bash, edit and write on a fixture (the plumbing task). `loca`, `ptc`: the benchmark's own tools, served by its adapter. */
export type Benchmark = "coding" | "loca" | "ptc";

export interface Limits {
	/** Calls of the tools, counted by the dispatcher; null: no cap (benchmark runs, user decision 2026-12-09). */
	maxToolCalls: number | null;
	/** Model replies; null: no cap (benchmark runs: a cap would stop C and D, one reply per pause, before the others). */
	maxTurns: number | null;
	/** Soft wall clock: the extension ends the episode and aborts the run. The runner kills the tree a little later. */
	wallClockMs: number;
	/** Characters; cuts each call line the harness renders (E's trace, C/D pauses); null: no cut (benchmark runs). */
	tCap: number | null;
}

export interface Task {
	id: string;
	/** The user messages. The episode starts with the first; each later one is sent after a `submit` (PTC-Bench multi-turn). */
	turns: string[];
	/** coding only: the task directory, the directory under it copied into the workspace, and the check run there after
	 *  the episode (exit 0 means pass; `{TASK_DIR}` is replaced by `dir`). */
	dir?: string;
	fixture?: string;
	check?: string[];
}

export interface EpisodeSpec {
	episodeId: string;
	variant: Variant;
	condition: Condition;
	benchmark: Benchmark;
	task: Task;
	/** Absolute path of pi's cwd: the fresh copy of the fixture (coding, also the tools' cwd), or an empty directory. */
	workspace: string;
	/** Benchmark runs: the adapter process serving the benchmark's tools over MCP stdio (benchmarks/adapters/run_adapter.sh). */
	adapter?: { command: string; args: string[] };
	/** pi model reference, `<provider>/<id>`. */
	model: string;
	thinking: string;
	limits: Limits;
	/** Absolute path of runs/<episodeId>. */
	logDir: string;
}

/** Reads the spec named by RVC_EPISODE. Throws when it is missing, so a misconfigured launch fails before any tool exists. */
export function loadSpec(): EpisodeSpec {
	const path = process.env.RVC_EPISODE;
	if (!path) throw new Error("RVC_EPISODE is not set; launch episodes with scripts/run-episode.ts");
	return JSON.parse(readFileSync(path, "utf8")) as EpisodeSpec;
}
