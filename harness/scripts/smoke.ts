// Runs one episode per configuration (all 10 by default) and writes, under runs/smoke-<ts>/:
// summary.md (status, check, submit, calls, compactions, maskings, usage per configuration) and rendered/<variant>-<condition>.md (the system
// prompt and tool definitions exactly as sent in the configuration's first provider request).
// Usage: node scripts/smoke.ts                      scripted policies (no API spend)
//        node scripts/smoke.ts --model anthropic/claude-haiku-5-5 --task <id> [--thinking low] [--only codex-C,dtc-A]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HARNESS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIGS = ["dtc-A", "dtc-F", "python-B", "python-C", "python-D", "python-E", "codex-B", "codex-C", "codex-D", "codex-E"];

const { values: a } = parseArgs({ options: { model: { type: "string" }, task: { type: "string" }, thinking: { type: "string" }, only: { type: "string" } } });
if (a.model && !a.task) throw new Error("--task is required with --model");
const configs = a.only ? a.only.split(",") : CONFIGS;
const out = join(HARNESS, "runs", `smoke-${new Date().toISOString().replace(/[:.]/g, "-")}`);
mkdirSync(join(out, "rendered"), { recursive: true });

const rows: string[] = [];
for (const cfg of configs) {
	const [variant, condition] = cfg.split("-");
	const args = [join(HARNESS, "scripts", "run-episode.ts"), "--variant", variant, "--condition", condition];
	if (a.model) args.push("--model", a.model, "--task", a.task!);
	if (a.thinking) args.push("--thinking", a.thinking);
	const r = JSON.parse(execFileSync(process.execPath, args, { cwd: HARNESS, encoding: "utf8", maxBuffer: 1 << 26 }));
	const logDir = join(HARNESS, "runs", r.episodeId);
	const first = JSON.parse(readFileSync(join(logDir, "payloads.jsonl"), "utf8").split("\n")[0]);
	writeFileSync(join(out, "rendered", `${cfg}.md`), render(cfg, first.api, first.payload));
	const u = r.usage;
	rows.push(`| ${cfg} | ${r.status} | ${r.pass} | ${r.submitted} | ${r.endReason} | ${r.toolCalls} | ${r.replies} | ${r.violations.length} | ${r.compactions} | ${r.maskings} (${r.maskingTokensSaved}) | ${u.uncached}/${u.cacheRead}/${u.cacheWrite}/${u.output}/${u.reasoning} | ${r.systemShas.length} | ${r.episodeId} |`);
	console.log(`${cfg}: ${r.status}`);
}
const head = "| config | status | pass | submitted | end reason | tool calls | replies | violations | compactions | maskings (tokens saved) | uncached/cacheRead/cacheWrite/output/reasoning | system shas | episode |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|";
writeFileSync(join(out, "summary.md"), `# Smoke ${a.model ?? "scripted"}${a.task ? ` task ${a.task}` : ""}\n\n${head}\n${rows.join("\n")}\n`);
console.log(out);

/** The system text and tool definitions of one provider payload, as markdown. */
function render(cfg: string, api: string, p: Record<string, any>): string {
	const text = (c: unknown) => (typeof c === "string" ? c : ((c ?? []) as { text?: string }[]).map((b) => b.text ?? "").join(""));
	const system = api === "anthropic-messages" ? text(p.system) : api === "openai-completions" ? text(p.messages[0].content) : (p.instructions ?? text(p.input?.[0]?.content));
	const tools = ((p.tools ?? []) as any[]).map((t) => t.function ?? t);
	const fence = "````";
	const toolText = tools.map((t) => `## Tool \`${t.name}\`\n\n${fence}\n${t.description}\n${fence}\n\nParameters:\n\n${fence}json\n${JSON.stringify(t.parameters ?? t.input_schema, null, 2)}\n${fence}`).join("\n\n");
	return `# ${cfg}\n\n## System prompt\n\n${fence}\n${system}\n${fence}\n\n${toolText}\n`;
}
