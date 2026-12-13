// Runs one episode: one pi process in --mode json with one variant entry (the spec passed through RVC_EPISODE).
// - coding: copies the task's fixture into a fresh workspace, runs pi there, then runs the task's check in it and
//   deletes it.
// - loca, ptc: pi runs in an empty directory; the variant entry starts the benchmark's adapter in WSL
//   (benchmarks/adapters/run_adapter.sh), which serves the tools and grades the episode at shutdown. The task's user
//   messages come from the adapter's `task` command. No tool-call or reply cap: the wall clock is the only runaway
//   guard (user decision 2026-12-09).
// The status comes from the harness logs and the check or grade, never from pi's exit code (a failed run still exits 0).
// Usage: node scripts/run-episode.ts --variant dtc --condition A [--task fix-median] [--model scripted/dtc-A]
//        [--thinking low] [--max-tool-calls 100] [--max-turns 100] [--timeout-ms <max-turns × 120000>]
//        node scripts/run-episode.ts --benchmark loca|ptc --variant dtc --condition A --task <id> --model <ref>
//        [--thinking low] [--timeout-ms <LOCA 2 h, PTC-Bench 30 min>]
//        Task ids: LOCA `<EnvName>-s<seed>` (e.g. AcademicWarningS2LEnv-s72); PTC-Bench `<split>/<task id>`.
//        `--model relay/me`: a person or an agent plays the model, with benchmarks/explore/relay_show.py and
//        relay_reply.py on runs/<episode>/relay.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fill, killTree } from "../src/core/session.ts";
import type { Benchmark, Condition, EpisodeSpec, Task, Variant } from "../src/core/spec.ts";
import { policies, type ScriptedServer, startRelayServer, startScriptedServer } from "./scripted-model.ts";

const HARNESS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_CLI = join(HARNESS, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const SCRIPTED_PORT = 18080; // agent-dir/models.json points the scripted provider here
const RELAY_PORT = 18083; // and the relay provider here
const ADAPTER = wslPath(join(HARNESS, "..", "benchmarks", "adapters", "run_adapter.sh"));
/** Benchmark runs: the wall clock, the only runaway guard. */
const BENCHMARK_WALL_CLOCK_MS: Record<string, number> = { loca: 2 * 3600_000, ptc: 30 * 60_000 };
const KILL_GRACE_MS = 30_000; // past the spec's soft wall clock, after which the extension should have ended the run
const CHECK_TIMEOUT_MS = 60_000;

const { values: a } = parseArgs({
	options: {
		benchmark: { type: "string", default: "coding" },
		variant: { type: "string" },
		condition: { type: "string" },
		task: { type: "string" },
		model: { type: "string" },
		thinking: { type: "string", default: "low" },
		"max-tool-calls": { type: "string", default: "100" },
		"max-turns": { type: "string", default: "100" },
		"timeout-ms": { type: "string" }, // default: 120 s per reply, so the wall clock cannot end an episode before max-turns does
	},
});
if (!a.variant || !a.condition) throw new Error("--variant and --condition are required");
const benchmark = a.benchmark as Benchmark;
const coding = benchmark === "coding";
if (!["coding", "loca", "ptc"].includes(benchmark)) throw new Error(`unknown benchmark ${benchmark}`);
const model = a.model ?? `scripted/${a.variant}-${a.condition}`;
const [provider, modelId] = [model.slice(0, model.indexOf("/")), model.slice(model.indexOf("/") + 1)];
const policy = provider === "scripted" ? policies[modelId] : undefined;
if (provider === "scripted" && !policy) throw new Error(`no scripted policy for ${modelId}`);
const taskId = a.task ?? policy?.task;
if (!taskId) throw new Error("--task is required for non-scripted models");

const episodeId = `${coding ? "" : `${benchmark}-`}${a.variant}-${a.condition}-${taskId.replace(/[^\w.-]/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`; // pid: concurrent drivers can start the same episode in the same ms
const logDir = join(HARNESS, "runs", episodeId);
mkdirSync(logDir, { recursive: true });
let task: Task;
let workspace: string;
let adapter: EpisodeSpec["adapter"];
if (coding) {
	const dir = join(HARNESS, "tasks", taskId);
	const { instruction, ...rest } = JSON.parse(readFileSync(join(dir, "task.json"), "utf8"));
	task = { id: taskId, dir, turns: [instruction], ...rest };
	workspace = mkdtempSync(join(tmpdir(), "ws-"));
	cpSync(join(dir, task.fixture!), workspace, { recursive: true });
} else {
	const wsl = (...args: string[]) => ["-d", "Ubuntu", "--", "bash", ADAPTER, benchmark, ...args];
	const out = execFileSync("wsl.exe", wsl("task", "--task", taskId), { encoding: "utf8", windowsHide: true, maxBuffer: 1 << 26 });
	task = { id: taskId, turns: JSON.parse(out.trim().split("\n").at(-1)!).turns };
	// pi's cwd: an empty directory inside the run, so <cwd> holds no user name.
	workspace = join(logDir, "cwd");
	mkdirSync(workspace);
	adapter = { command: "wsl.exe", args: wsl("serve", "--task", taskId, "--episode", episodeId, "--out", wslPath(join(logDir, "adapter"))) };
}
const maxTurns = Number(a["max-turns"]);
const spec: EpisodeSpec = {
	episodeId,
	variant: a.variant as Variant,
	condition: a.condition as Condition,
	benchmark,
	task,
	workspace,
	adapter,
	model,
	thinking: a.thinking,
	limits: coding
		? { maxToolCalls: Number(a["max-tool-calls"]), maxTurns, wallClockMs: a["timeout-ms"] ? Number(a["timeout-ms"]) : maxTurns * 120_000, tCap: 80_000 }
		: { maxToolCalls: null, maxTurns: null, wallClockMs: a["timeout-ms"] ? Number(a["timeout-ms"]) : BENCHMARK_WALL_CLOCK_MS[benchmark], tCap: null },
	logDir,
};
const specPath = join(logDir, "spec.json");
writeFileSync(specPath, `${JSON.stringify(spec, null, "\t")}\n`);

const server: ScriptedServer | undefined = policy
	? await startScriptedServer(SCRIPTED_PORT, join(logDir, "scripted.jsonl"))
	: provider === "relay"
		? await startRelayServer(RELAY_PORT, join(logDir, "relay"))
		: undefined;
const args = [
	PI_CLI,
	"--mode", "json",
	"--offline",
	"--agent-dir", join(HARNESS, "agent-dir"),
	"--session-dir", join(logDir, "pi"),
	"-ne", "-nbt", "-ns", "-np", "-nc", "--no-themes",
	"-e", join(HARNESS, "src", "ext", `${a.variant}.ts`),
	"--model", model,
	"--thinking", a.thinking,
	task.turns[0],
];
const started = Date.now();
const child = spawn(process.execPath, args, { cwd: workspace, env: { ...process.env, RVC_EPISODE: specPath }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
child.stdout.pipe(createWriteStream(join(logDir, "pi-events.jsonl")));
child.stderr.pipe(createWriteStream(join(logDir, "pi-stderr.log")));
let timedOut = false;
const killer = setTimeout(() => {
	timedOut = true;
	killTree(child.pid!);
}, spec.limits.wallClockMs + KILL_GRACE_MS);
const exitCode = await new Promise<number | null>((ok) => child.on("exit", ok));
const exited = Date.now();
clearTimeout(killer);
const orphans = liveDescendants(child.pid!, started, exited);
for (const p of orphans) killTree(p.ProcessId);
await server?.close();

// The workspace is graded as it stands, whether or not submit was called.
const check = task.check
	? spawnSync(task.check[0], task.check.slice(1).map((s) => fill(s, { TASK_DIR: task.dir! })), { cwd: workspace, encoding: "utf8", timeout: CHECK_TIMEOUT_MS, windowsHide: true })
	: undefined;
let workspaceRemoved = true;
try {
	rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
} catch {
	workspaceRemoved = false;
}

const lines = existsSync(join(logDir, "harness.jsonl"))
	? readFileSync(join(logDir, "harness.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
	: [];
const end = lines.find((l) => l.ev === "episode_end");
const harnessErrors = lines.filter((l) => l.ev === "hook_error" || l.ev === "assert_failed");
const scriptedFailures = server?.failures ?? [];
const grade = lines.find((l) => l.ev === "grade"); // benchmark runs: the benchmark's own grader, run at shutdown
const pass = check ? check.status === 0 : grade ? grade.grade?.pass === true : null;
const checkBroken = check?.error && (check.error as NodeJS.ErrnoException).code !== "ETIMEDOUT"; // could not run; a timeout is a fail
const status = timedOut
	? "timeout"
	: !end
		? "crashed"
		: harnessErrors.length || scriptedFailures.length || orphans.length || !workspaceRemoved || checkBroken || (!coding && !grade)
			? "harness_error"
			: pass === null
				? "unchecked"
				: pass
					? "pass"
					: "fail";
const usage = lines.filter((l) => l.ev === "usage"); // one per model reply
const compactions = lines.filter((l) => l.ev === "compaction");
const summaries = compactions.map((c) => c.summaryUsage).filter(Boolean); // compaction summary requests (outside the payload hook)
const toolCallEvents = lines.filter((l) => l.ev === "tool_call");
const sumOf = (rows: any[], k: string) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);
const tokens = (rows: any[]) => ({ uncached: sumOf(rows, "uncached"), cacheRead: sumOf(rows, "cacheRead"), cacheWrite: sumOf(rows, "cacheWrite"), cacheWrite1h: sumOf(rows, "cacheWrite1h"), output: sumOf(rows, "output"), reasoning: sumOf(rows, "reasoning") });
const costParts = (rows: any[]) => Object.fromEntries(["input", "output", "cacheRead", "cacheWrite"].map((k) => [k, rows.reduce((s, r) => s + (r.costParts?.[k] ?? 0), 0)]));
const countBy = (rows: any[], key: (r: any) => string) => rows.reduce((o: Record<string, number>, r) => ((o[key(r)] = (o[key(r)] ?? 0) + 1), o), {});
const maskingEvents = lines.filter((l) => l.ev === "masking"); // F: one per request the masking touches
const result = {
	episodeId,
	benchmark,
	task: taskId,
	status,
	endReason: end?.reason ?? null,
	submitted: end?.submitted ?? false,
	pass,
	check: check ? { exitCode: check.status, error: check.error?.message, output: `${check.stdout}${check.stderr}`.slice(-2000) } : null,
	grade: grade?.grade ?? null,
	answers: grade?.answers ?? null,
	toolCalls: end?.toolCalls ?? null,
	replies: end?.replies ?? null,
	violations: lines.filter((l) => l.ev === "violation").map((l) => l.kind),
	maskings: maskingEvents.filter((l) => l.changed).length, // requests whose masking differs from the previous request's
	maskingTokensSaved: maskingEvents.reduce((s, l) => s + l.tokensSaved, 0), // summed over requests
	compactions: compactions.length,
	compactionList: compactions.map((c) => ({
		n: c.n,
		afterReply: c.afterReply,
		reason: c.reason,
		tokensBefore: c.tokensBefore,
		tokensAfter: c.tokensAfter,
		summaryCost: c.summaryUsage?.cost ?? null,
		thinkingBlocksDropped: c.thinkingBlocksDropped,
		cacheRead: [c.cacheReadBefore ?? null, c.cacheReadAfter ?? null],
		pause: c.pause,
	})),
	usage: tokens(usage), // model replies; reasoning (thinking) is a subset of output, cacheWrite1h a subset of cacheWrite
	summaryUsage: tokens(summaries), // compaction summary requests
	cost: {
		total: sumOf(usage, "cost") + sumOf(summaries, "cost"),
		replies: sumOf(usage, "cost"),
		summaries: sumOf(summaries, "cost"),
		repliesParts: costParts(usage),
		summariesParts: costParts(summaries),
	},
	modelCalls: {
		requests: lines.filter((l) => l.ev === "provider_request").length, // payloads sent, aborted ones included
		replies: usage.length,
		failed: usage.filter((l) => l.stopReason === "error" || l.stopReason === "aborted").length,
		summaryRequests: summaries.length,
		summaryFailures: lines.filter((l) => l.ev === "compaction_failed").length,
		stopReasons: countBy(usage, (l) => l.stopReason),
		contextTokensMax: Math.max(0, ...usage.map((l) => l.contextTokens ?? 0)),
		modelMs: sumOf(usage, "ms"),
	},
	toolCallsByName: countBy(toolCallEvents, (l) => l.name), // benchmark tool calls, direct or from scripts
	toolErrors: toolCallEvents.filter((l) => l.isError).length,
	toolMs: sumOf(toolCallEvents, "ms"),
	events: countBy(lines, (l) => l.ev), // every harness.jsonl event, counted
	systemShas: [...new Set(lines.filter((l) => l.ev === "provider_request").map((l) => l.systemSha))],
	harnessErrors,
	scriptedFailures,
	orphans,
	workspaceRemoved,
	exitCode,
	wallMs: Date.now() - started,
};
writeFileSync(join(logDir, "result.json"), `${JSON.stringify(result, null, "\t")}\n`);
console.log(JSON.stringify(result, null, 2));

/** A Windows path as WSL sees it: C:\path\x becomes /mnt/c/path/x. */
function wslPath(p: string): string {
	return `/mnt/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, "/")}`;
}

/**
 * Processes still alive whose ancestry leads to `pid` (pi has exited, so these would be orphans). Windows reuses the PIDs
 * of exited processes, pi's included, so a process counts as a child only if it was created within its parent's lifetime.
 */
function liveDescendants(pid: number, started: number, exited: number): { ProcessId: number; ParentProcessId: number; Name: string; Created: number }[] {
	const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{n='Created';e={if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }}} | ConvertTo-Json -Compress"], { encoding: "utf8" });
	const all = JSON.parse(out) as { ProcessId: number; ParentProcessId: number; Name: string; Created: number }[];
	const found: typeof all = [];
	const life = new Map<number, [number, number]>([[pid, [started, exited]]]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const p of all) {
			const span = life.get(p.ParentProcessId);
			if (span && !life.has(p.ProcessId) && p.Created >= span[0] && p.Created <= span[1]) {
				life.set(p.ProcessId, [p.Created, Infinity]);
				found.push(p);
				grew = true;
			}
		}
	}
	return found;
}
