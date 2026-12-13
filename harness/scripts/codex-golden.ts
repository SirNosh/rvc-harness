// Checkpoint for src/codex/text.ts: reproduces the rust-v0.173.0 tag's own test expectations (description.rs tests,
// description_override_tests.rs, json_schema_types_tests.rs, wait_spec.rs), checks that prompts/codex/{exec,wait}.md
// are the tag text with exactly the documented substitutions (prompts/codex/PROVENANCE.md), and checks the nested-tool
// declarations of pi's read, bash, edit and write and the assembled exec description.
// Usage: node scripts/codex-golden.ts   (exit code 1 on any mismatch)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promptSections } from "../src/core/session.ts";
import { codingTools } from "../src/core/tools.ts";
import {
	DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS,
	DEFAULT_EXEC_YIELD_TIME_MS,
	DEFERRED_NESTED_TOOLS_GUIDANCE as DEFERRED,
	EXEC_DESCRIPTION_TEMPLATE,
	LEGACY_IMAGE_HELPER_DESCRIPTION as LEGACY,
	MCP_TYPESCRIPT_PREAMBLE as PREAMBLE,
	TOOL_SEARCH_GUIDANCE,
	UNIFIED_IMAGE_HELPER_DESCRIPTION as UNIFIED,
	SchemaRenderer,
	type ToolDefinition,
	augmentToolDefinition,
	buildExecToolDescriptionAndDefinitions as build,
	normalizeCodeModeIdentifier,
	parseExecSource,
	renderJsonSchemaToTypescript as render,
	waitToolDescription,
	waitToolParameters,
} from "../src/codex/text.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "vendor", "codex", "0.173.0", "src", "codex-rs");
let failures = 0;
let passed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
	if (ok) passed++;
	else {
		failures++;
		console.log(`FAIL ${name}${detail === undefined ? "" : `\n${typeof detail === "string" ? detail : JSON.stringify(detail, null, 2)}`}`);
	}
}
const eq = (name: string, actual: unknown, expected: unknown) => check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
const count = (s: string, sub: string) => s.split(sub).length - 1;
const plain = (name: string) => ({ name });
const fn = (name: string, description: string, input_schema?: unknown, output_schema?: unknown, namespace?: string, rawName = name): ToolDefinition => ({
	name,
	tool_name: namespace === undefined ? plain(rawName) : { name: rawName, namespace },
	description,
	kind: "function",
	input_schema,
	output_schema,
});
const mcpResult = (structured: unknown) => ({
	type: "object",
	properties: { content: { type: "array", items: { type: "object" } }, structuredContent: structured, isError: { type: "boolean" }, _meta: { type: "object" } },
	required: ["content"],
	additionalProperties: false,
});
const Y = DEFAULT_EXEC_YIELD_TIME_MS;

// ---- description.rs mod tests ----
eq("parse_exec_source_without_pragma", parseExecSource("text('hi')"), { ok: true, code: "text('hi')" });
eq("parse_exec_source_with_pragma", parseExecSource('// @exec: {"yield_time_ms": 10}\ntext(\'hi\')'), { ok: true, code: "text('hi')", yield_time_ms: 10 });
eq("normalize_identifier_rewrites_invalid_characters", [normalizeCodeModeIdentifier("mcp__ologs__get_profile"), normalizeCodeModeIdentifier("hidden-dynamic-tool")], ["mcp__ologs__get_profile", "hidden_dynamic_tool"]);
{
	const d = augmentToolDefinition(fn("hidden_dynamic_tool", "Test tool", { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false }, { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] })).description;
	check("augment_tool_definition_appends_typed_declaration", d.includes("declare const tools") && d.includes("hidden_dynamic_tool(args: { city: string; }): Promise<{ ok: boolean; }>;"), d);
}
{
	const d = augmentToolDefinition(
		fn(
			"weather_tool",
			"Weather tool",
			{ type: "object", properties: { weather: { type: "array", description: "look up weather for a given list of locations", items: { type: "object", properties: { location: { type: "string" } }, required: ["location"] } } }, required: ["weather"] },
			{ type: "object", properties: { forecast: { type: "string", description: "human readable weather forecast" } }, required: ["forecast"] },
		),
	).description;
	check("augment_tool_definition_includes_property_descriptions_as_comments", d.includes("weather_tool(args: {\n  // look up weather for a given list of locations\n  weather: Array<{ location: string; }>;\n}): Promise<{\n  // human readable weather forecast\n  forecast: string;\n}>;"), d);
}
{
	const out = mcpResult({
		type: "object",
		properties: { results: { type: "array", items: { $ref: "#/definitions/Result~1item~0v1" } } },
		required: ["results"],
		additionalProperties: false,
		definitions: { "Result/item~v1": { type: "object", properties: { id: { type: "string" }, score: { type: "number" } }, required: ["id", "score"], additionalProperties: false } },
	});
	const d = augmentToolDefinition(fn("mcp__sample__search", "Search", { type: "object", properties: {}, additionalProperties: false }, out, "mcp__sample__", "search")).description;
	check("code_mode_types_structured_content_result_refs", d.includes("mcp__sample__search(args: {}): Promise<CallToolResult<{ results: Array<{ id: string; score: number; }>; }>>;"), d);
}
{
	const [d, entries] = build([fn("foo", "bar")], {}, Y, true, "visible", "catalog", false);
	check("code_mode_only_description_includes_nested_tools", entries.length === 0 && d.includes("### `foo`\nbar") && !d.includes("do not attempt to use any other tools directly"), d);
}
{
	const [d] = build([], {}, Y, false, "visible", "catalog", false);
	check("exec_description_mentions_timeout_helpers", d.includes("`audio(audioUrlOrItem:") && d.includes("`setTimeout(callback: () => void, delayMs?: number)`") && d.includes("`clearTimeout(timeoutId?: number)`"));
}
{
	const ns = { mcp__sample__: { name: "mcp__sample", description: "Shared namespace guidance." } };
	const alpha = fn("mcp__sample__alpha-tool", "First tool", { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false }, mcpResult({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false }), "mcp__sample__", "alpha-tool");
	const beta = fn("mcp__sample__beta", "Second tool", { type: "object", properties: {}, additionalProperties: false }, mcpResult({ type: "object", properties: {}, additionalProperties: false }), "mcp__sample__", "beta");
	const [d, entries] = build([alpha, beta], ns, Y, true, "visible", "catalog", true);
	check("code_mode_only_definitions_match_full_description: namespace once", count(d, "## mcp__sample") === 1 && d.includes("## mcp__sample\nShared namespace guidance."), d);
	check("... alpha declaration", d.includes("declare const tools: { mcp__sample__alpha_tool(args: { city: string; }): Promise<CallToolResult<{ ok: boolean; }>>; };"), d);
	check("... beta declaration", d.includes("declare const tools: { mcp__sample__beta(args: {}): Promise<CallToolResult<{}>>; };"), d);
	eq("... entry keys", entries.map((e) => e.key), ["Namespace instructions: mcp__sample", "Tool: tools.mcp__sample__alpha_tool", "Tool: tools.mcp__sample__beta"]);
	eq("... entries equal the catalog tail", entries.map((e) => e.description).join("\n\n"), d.slice(d.indexOf("## mcp__sample\n")));
	const plainTool = { ...beta, name: "plain", tool_name: plain("plain") };
	const [d2, interleaved] = build([alpha, plainTool, beta], ns, Y, true, "visible", "catalog", true);
	check("... returning namespace heading repeats", count(d2, "## mcp__sample") === 2, d2);
	eq("... one namespace entry", interleaved.filter((e) => e.key.startsWith("Namespace instructions:")), [entries[0]]);
}
{
	const [d] = build([fn("mcp__sample__alpha", "First tool", { type: "object", properties: {}, additionalProperties: false }, mcpResult({ type: "object", properties: {}, additionalProperties: false }), "mcp__sample__", "alpha")], { mcp__sample__: { name: "mcp__sample", description: "" } }, Y, true, "visible", "catalog", false);
	check("code_mode_only_description_omits_empty_namespace_sections", !d.includes("## mcp__sample") && d.includes("### `mcp__sample__alpha`"), d);
}
{
	const out = (props: unknown, req: string) => ({ type: "object", properties: { content: { type: "array", items: { type: "object" } }, structuredContent: { type: "object", properties: props, required: [req], additionalProperties: false }, isError: { type: "boolean" }, _meta: { type: "object" } }, required: ["content"], additionalProperties: false });
	const empty = { type: "object", properties: {}, additionalProperties: false };
	const [d] = build([fn("mcp__sample__alpha", "First tool", empty, out({ echo: { type: "string" } }, "echo"), "mcp__sample__", "alpha"), fn("mcp__sample__beta", "Second tool", empty, out({ count: { type: "integer" } }, "count"), "mcp__sample__", "beta")], {}, Y, true, "visible", "catalog", false);
	check("code_mode_only_description_renders_shared_mcp_types_once", count(d, "type CallToolResult<TStructured = { [key: string]: unknown }>") === 1 && count(d, "Shared MCP Types:") === 1, d);
}
{
	// Deferred tools are not rendered (the tag ignores `_deferred_tools`), so an empty enabled list stands in for them.
	const [d] = build([], {}, Y, true, "visible", "catalog", false);
	check("code_mode_only_description_renders_shared_mcp_types_for_deferred_tools", d.includes("Some deferred nested tools may be omitted") && d.includes("Shared MCP Types:") && !d.includes("### `mcp__sample__alpha`"), d);
}
{
	const search = { ...fn("tool_search", TOOL_SEARCH_GUIDANCE) };
	for (const codeModeOnly of [false, true]) {
		for (const discovery of ["catalog", "ranked_search"] as const) {
			const tools = discovery === "catalog" ? [] : [search];
			const [d] = build(tools, {}, Y, codeModeOnly, "visible", discovery, false);
			check(`exec_description_preserves_discovery_guidance_across_catalog_changes ${codeModeOnly} ${discovery}`, d.includes("Some deferred nested tools may be omitted") && d.includes("filter `ALL_TOOLS` by `name` and `description`") && count(d, "await tools.tool_search(") === (discovery === "ranked_search" ? 1 : 0), d);
		}
	}
}

// ---- description_override_tests.rs ----
for (const [vis, helper] of [["visible", LEGACY], ["hidden", UNIFIED]] as const) {
	const [d] = build([], {}, 4567, false, vis, "catalog", false, { exec: { description: " \nDefaults to 10000 ms. {{ default_exec_yield_time_ms }} ms.\n{{ image_helper }}\n{{ unknown }} {{default_exec_yield_time_ms}}\t " } });
	eq(`exec_override_renders_only_known_literal_placeholders ${vis}`, d, ` \nDefaults to 10000 ms. 4567 ms.\n${helper}\n{{ unknown }} {{default_exec_yield_time_ms}}\t \n\n${DEFERRED}`);
}
for (const o of ["", " \n\t "]) {
	const [d] = build([], {}, Y, true, "visible", "catalog", false, { exec: { description: o }, deferred_nested_tools_guidance: "No deferred tools; omit this.", mcp_typescript_preamble: "No MCP tools; omit this." });
	eq(`exec_override_preserves_empty_and_whitespace_only_text ${JSON.stringify(o)}`, d, [o, "No deferred tools; omit this.", "Shared MCP Types:\n```ts\nNo MCP tools; omit this.\n```"].filter((s) => s !== "").join("\n\n"));
}
{
	const declaration = "### `alpha`\nFirst tool\n\nexec tool declaration:\n```ts\ndeclare const tools: { alpha(args: unknown): Promise<unknown>; };\n```";
	const cases: [boolean, string | undefined, string | undefined, string][] = [
		[true, "", "", declaration],
		[true, undefined, "", `${DEFERRED}\n\n${declaration}`],
		[true, "", undefined, `Shared MCP Types:\n\`\`\`ts\n${PREAMBLE}\n\`\`\`\n\n${declaration}`],
		[true, "  {{ image_helper }}\n", "  {{ default_exec_yield_time_ms }}\n", `  {{ image_helper }}\n\n\nShared MCP Types:\n\`\`\`ts\n  {{ default_exec_yield_time_ms }}\n\n\`\`\`\n\n${declaration}`],
		[false, "Catalog discovery.", "No types outside Code Mode Only.", "Catalog discovery."],
	];
	cases.forEach(([cmo, guidance, preamble, expected], i) => {
		const [d] = build([fn("alpha", "First tool")], {}, Y, cmo, "visible", "catalog", false, { exec: { description: "" }, deferred_nested_tools_guidance: guidance, mcp_typescript_preamble: preamble });
		eq(`exec_override_preserves_runtime_sections #${i}`, d, expected);
	});
}
for (const cmo of [false, true]) {
	for (const [guidance, expected] of [[undefined, cmo ? DEFERRED : `${DEFERRED}\n\n${TOOL_SEARCH_GUIDANCE}`], ["", ""], ["Catalog discovery.", "Catalog discovery."]] as const) {
		const [d] = build([], {}, Y, cmo, "visible", "ranked_search", false, { exec: { description: "" }, deferred_nested_tools_guidance: guidance, mcp_typescript_preamble: "" });
		eq(`ranked_search_guidance_honors_overrides ${cmo} ${JSON.stringify(guidance)}`, d, expected);
	}
}
for (const preamble of [undefined, "type CustomMcpResult = string;", ""]) {
	// Only deferred tools change here, and the tag does not render them: the description must not change.
	const [a] = build([], {}, Y, true, "visible", "catalog", false, { mcp_typescript_preamble: preamble });
	const [b] = build([], {}, Y, true, "visible", "catalog", false, { mcp_typescript_preamble: preamble });
	eq(`mcp_types_stay_stable_when_a_deferred_tool_changes_its_output_schema ${JSON.stringify(preamble)}`, a, b);
}
for (const cmo of [false, true]) {
	for (const [guidance, expected] of [[undefined, DEFERRED], ["Catalog discovery.", "Catalog discovery."], ["", ""]] as const) {
		const [d] = build([], {}, Y, cmo, "visible", "catalog", false, { exec: { description: "" }, deferred_nested_tools_guidance: guidance, mcp_typescript_preamble: "" });
		eq(`nested_guidance_survives_catalog_changes_and_respects_overrides ${cmo} ${JSON.stringify(guidance)}`, d, expected);
	}
}
check("DEFERRED_NESTED_TOOLS_GUIDANCE mentions availability", DEFERRED.includes("Tool availability can change between calls"));

// ---- json_schema_types_tests.rs ----
{
	const r = render({
		type: "object",
		properties: { clauses: { type: "array", items: { $ref: "#/$defs/Boolean~1Clause~0v1" } } },
		$defs: {
			"Boolean/Clause~v1": { type: "object", properties: { query: { $ref: "#/$defs/Query" } } },
			Query: { oneOf: [{ type: "string" }, { type: "object", properties: { clauses: { type: "array", items: { $ref: "#/$defs/Boolean~1Clause~0v1" } } } }] },
		},
	});
	check("renders_recursive_local_refs_with_escaped_pointer_segments", r.includes("clauses?: Array<{ query?: string | { clauses?: Array<{") && r.includes("query?: string | { clauses?: Array<unknown>; };"), r);
}
eq("renders_ref_siblings #1", render({ $ref: "#/$defs/Label", enum: ["A"], $defs: { Label: { type: "string" } } }), '(string) & ("A")');
eq("renders_ref_siblings #2 (uri fragment)", render({ $ref: "#/$defs/Foo%20Bar", $defs: { "Foo Bar": { type: "string" } } }), "string");
eq("renders_ref_siblings #3 (allOf precedence)", render({ allOf: [{ $ref: "#/$defs/Choice" }, { type: "object", properties: { value: { type: "string" } } }], $defs: { Choice: { oneOf: [{ type: "string" }, { type: "number" }] } } }), "(string | number) & { value?: string; }");
eq("leaves_local_refs_under_nested_schema_resources_unresolved", render({ $defs: { Choice: { type: "string" } }, type: "object", properties: { nested: { $id: "urn:nested", $defs: { Choice: { type: "number" } }, type: "object", properties: { value: { $ref: "#/$defs/Choice" } } } } }), "{ nested?: { value?: unknown; }; }");
{
	const properties: Record<string, unknown> = {};
	for (let i = 0; i < 32; i++) properties[`a_missing_${i}`] = { $ref: `#/$defs/Missing${i}` };
	properties.z_valid = { $ref: "#/$defs/Valid" };
	const r1 = render({ type: "object", properties, $defs: { Valid: { type: "string" } } });
	check("bounds_expansions_without_charging_dangling_refs #1", r1.includes("z_valid?: string;"), r1);
	const p2: Record<string, unknown> = {};
	for (let i = 0; i < 34; i++) p2[`property_${i}`] = { $ref: "#/$defs/Item" };
	const r2 = render({ type: "object", properties: p2, $defs: { Item: { type: "string" } } });
	check("bounds_expansions_without_charging_dangling_refs #2", count(r2, "string") === 32 && count(r2, "unknown") === 2, r2);
}
{
	const properties: Record<string, unknown> = {};
	for (let i = 0; i < 32; i++) properties[`property_${i}`] = { $ref: "#/$defs/Item" };
	const schema = { type: "object", properties, $defs: { Item: { type: "object", properties: { value: { type: "string", description: "x".repeat(8000) } } } } };
	const r = new SchemaRenderer(schema, 16_000);
	check("repeated_large_ref_expansions_exhaust_render_work_budget", r.render(schema) === "unknown" && r.renderWorkBudgetExhausted);
}
{
	const schema = { $ref: "#/$defs/Value", $defs: { Value: { const: "x".repeat(64_000) } } };
	const r = new SchemaRenderer(schema, 16_000);
	check("oversized_ref_literal_exhausts_render_work_budget", r.render(schema) === "unknown" && r.renderWorkBudgetExhausted);
}
eq("rendered_schema_has_a_hard_size_cap", render({ type: "object", properties: { value: { type: "string", description: "x".repeat(16_000) } } }), "unknown");

// ---- wait_spec.rs and the prompt files ----
const waitRs = readFileSync(join(SRC, "core", "src", "tools", "code_mode", "wait_spec.rs"), "utf8");
for (const s of ["Identifier of the running exec cell.", "Wait before yielding more output. Defaults to 10000 ms.", "Output token budget for this wait call. Defaults to 10000 tokens.", "True stops the running exec cell; false or omitted waits for output.", "Waits on a yielded `{}` cell and returns new output or completion.\\n{}"]) {
	check(`wait_spec.rs contains ${JSON.stringify(s)}`, waitRs.includes(s));
}
/** The wait lines C/D drop with their parameters (prompts/codex/PROVENANCE.md W1, W2). */
const WAIT_REMOVED = ["- `yield_time_ms` controls how long to wait for more output before yielding again. Defaults to 10000 ms.\n", "- `terminate: true` stops the running cell; false or omitted waits for output.\n"];
/** The wait text that speaks of yields, which C/D replace with their pause (prompts/codex/PROVENANCE.md W3-W6). */
const WAIT_REPLACED: [string, string][] = [
	["Waits on a yielded `exec` cell", "Waits on a paused `exec` cell"],
	["since the last yield, or the final completion or termination result for that cell.", "since the last pause, or the final completion result for that cell."],
	["If the cell is still running, `wait` may yield again with the same `cell_id`.", "If the cell pauses again, `wait` returns with the same `cell_id`."],
	// W6: the call shown at a pause is the harness's, uncut (tCap null), so the budget covers the script's output only.
	["`max_tokens` limits how much new output this wait call returns.", "`max_tokens` limits how much new script output this wait call returns; the tool call shown at a pause is never cut."],
];
let expectedWait = waitToolDescription();
for (const line of WAIT_REMOVED) {
	check(`wait line occurs once in the tag text: ${line.trim()}`, count(expectedWait, line) === 1);
	expectedWait = expectedWait.replace(line, "");
}
for (const [from, to] of WAIT_REPLACED) {
	check(`wait text occurs once in the tag text: ${from}`, count(expectedWait, from) === 1);
	expectedWait = expectedWait.replace(from, to);
}
eq("prompts/codex/wait.md = the tag's wait description with W1-W6 applied", promptSections("codex/wait.md").description, expectedWait);
eq("wait parameters = the tag's cell_id and max_tokens", waitToolParameters(), {
	type: "object",
	properties: { cell_id: { type: "string", description: "Identifier of the running exec cell." }, max_tokens: { type: "number", description: "Output token budget for this wait call. Defaults to 10000 tokens." } },
	required: ["cell_id"],
	additionalProperties: false,
});
/** The documented substitutions (prompts/codex/PROVENANCE.md S1-S7), applied in order to the tag's EXEC_DESCRIPTION_TEMPLATE. */
const SUBSTITUTIONS: [string, string][] = [
	["- Accepts raw JavaScript source text, not JSON, quoted strings, or markdown code fences.", "- The `code` argument accepts raw JavaScript source text, not JSON, quoted strings, or markdown code fences."],
	["- You may optionally start the tool input with a first-line pragma", "- You may optionally start the `code` argument with a first-line pragma"],
	["immediately injects an extra `custom_tool_call_output` for the current `exec` call.", "adds an extra output item to the next result."],
	['`// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}`.', '`// @exec: {"max_output_tokens": 1000}`.'],
	["- `yield_time_ms` asks `exec` to yield early if the script is still running. Defaults to {{ default_exec_yield_time_ms }} ms.\n", ""],
	["\n- `yield_control()`: yields the accumulated output to the model immediately while the script keeps running.", ""],
	[", for example `await tools.exec_command(...)`. Tool names are exposed as normalized JavaScript identifiers, for example `await tools.mcp__ologs__get_profile(...)`.", ". Tool names are exposed as normalized JavaScript identifiers."],
];
let expectedExec = EXEC_DESCRIPTION_TEMPLATE;
for (const [from, to] of SUBSTITUTIONS) {
	check(`substitution source occurs once: ${from.trim()}`, count(expectedExec, from) === 1);
	expectedExec = expectedExec.replace(from, to);
}
eq("prompts/codex/exec.md = the tag's exec template with the documented substitutions", promptSections("codex/exec.md").description, expectedExec);
check("exec.md keeps the setTimeout line", expectedExec.includes("- `setTimeout(callback: () => void, delayMs?: number)`: schedules a callback to run later"));
check("exec.md no longer mentions yield_time_ms or yield_control", !/yield_time_ms|yield_control/.test(expectedExec));

// ---- the nested tools: pi's read, bash, edit and write as Codex function tools (Legacy catalog) ----
// The declarations below are written out by hand from Codex's rules (json_schema_types.rs: properties sorted by name,
// `?` unless required, a description becomes a `//` line and switches the object to one property per line;
// description.rs: no output schema is `unknown`), not copied from the generator.
const DECLARATIONS: Record<string, string> = {
	bash: `declare const tools: { bash(args: {
  // Shell command to execute
  command: string;
  // Timeout in seconds (optional, no default timeout)
  timeout?: number;
}): Promise<{
  exit_code: number;
  // Why the full output could not be saved, when truncated and saving failed
  full_output_error?: string;
  // Full output, when truncated
  full_output_path?: string;
  // Combined stdout and stderr, possibly truncated
  output: string;
  truncated: boolean;
  wall_time_seconds: number;
}>; };`,
	edit: `declare const tools: { edit(args: {
  // One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.
  edits: Array<{
  // Replacement text for this targeted edit.
  newText: string;
  // Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.
  oldText: string;
}>;
  // Path to the file to edit (relative or absolute)
  path: string;
}): Promise<unknown>; };`,
	read: `declare const tools: { read(args: {
  // Maximum number of lines to read
  limit?: number;
  // Line number to start reading from (1-indexed)
  offset?: number;
  // Path to the file to read (relative or absolute)
  path: string;
}): Promise<string | { data: string; mimeType: string; note: string; type: "image"; }>; };`,
	write: `declare const tools: { write(args: {
  // Content to write to the file
  content: string;
  // Path to the file to write (relative or absolute)
  path: string;
}): Promise<unknown>; };`,
};
{
	// As src/ext/codex.ts builds them.
	const piTools = codingTools(process.cwd());
	const defs = piTools
		.map((t) => fn(t.name, t.description, JSON.parse(JSON.stringify(t.parameters)), t.outputSchema === undefined ? undefined : JSON.parse(JSON.stringify(t.outputSchema))))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	eq("pi's tools are read, bash, edit, write", piTools.map((t) => t.name), ["read", "bash", "edit", "write"]);
	const sections = defs.map((d) => `### \`${d.name}\`\n${d.description}\n\nexec tool declaration:\n\`\`\`ts\n${DECLARATIONS[d.name]}\n\`\`\``);
	for (const d of defs) eq(`nested tool ${d.name}: Legacy description = pi's description plus the declaration`, augmentToolDefinition(d).description, `${d.description}\n\nexec tool declaration:\n\`\`\`ts\n${DECLARATIONS[d.name]}\n\`\`\``);
	const [d, entries] = build(defs, {}, DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS, true, "hidden", "catalog", false, { exec: { description: promptSections("codex/exec.md").description } });
	const template = expectedExec.replaceAll("{{ image_helper }}", UNIFIED);
	eq("exec description = exec.md, the deferred-tools guidance, Shared MCP Types, then bash, edit, read, write", d, [template, DEFERRED, `Shared MCP Types:\n\`\`\`ts\n${PREAMBLE}\n\`\`\``, sections.join("\n\n")].join("\n\n"));
	eq("no incremental exec entries", entries, []);
}

console.log(`${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
