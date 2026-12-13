// Port of Codex Code Mode's model-visible text at tag rust-v0.173.0 (vendor/codex/0.173.0/src/codex-rs):
// - exec description assembly and nested-tool declarations: code-mode-protocol/src/description.rs
// - JSON Schema -> TypeScript: code-mode-protocol/src/json_schema_types.rs
// - exec source pragma parsing and its error strings: description.rs parse_exec_source
// - wait spec: core/src/tools/code_mode/wait_spec.rs; output header and status: output.rs, mod.rs format_script_status
// The raw-string constants are read from the vendored description.rs, so they are the tag's bytes, not a transcription.
// scripts/codex-golden.ts reproduces the tag's own test expectations against this file.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "vendor", "codex", "0.173.0", "src", "codex-rs");
const DESCRIPTION_RS = readFileSync(join(SRC, "code-mode-protocol", "src", "description.rs"), "utf8");

function rustConst(name: string): string {
	const m = new RegExp(`const ${name}: &str = r#"([\\s\\S]*?)"#;`).exec(DESCRIPTION_RS);
	if (!m) throw new Error(`description.rs has no raw string constant ${name}`);
	return m[1];
}

export const DEFERRED_NESTED_TOOLS_GUIDANCE = rustConst("DEFERRED_NESTED_TOOLS_GUIDANCE");
export const TOOL_SEARCH_GUIDANCE = rustConst("TOOL_SEARCH_GUIDANCE");
export const LEGACY_IMAGE_HELPER_DESCRIPTION = rustConst("LEGACY_IMAGE_HELPER_DESCRIPTION");
export const UNIFIED_IMAGE_HELPER_DESCRIPTION = rustConst("UNIFIED_IMAGE_HELPER_DESCRIPTION");
export const EXEC_DESCRIPTION_TEMPLATE = rustConst("EXEC_DESCRIPTION_TEMPLATE");
export const WAIT_DESCRIPTION_TEMPLATE = rustConst("WAIT_DESCRIPTION_TEMPLATE");
export const MCP_TYPESCRIPT_PREAMBLE = rustConst("MCP_TYPESCRIPT_PREAMBLE");
export const CODE_MODE_PRAGMA_PREFIX = "// @exec:";

/** core/src/config/mod.rs L1277 at the tag (DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS); core always sends it to the host. */
export const DEFAULT_CODE_MODE_EXEC_YIELD_TIME_MS = 30_000;
/** code-mode-protocol/src/runtime.rs: the host-side default when the client omits exec's yield time. */
export const DEFAULT_EXEC_YIELD_TIME_MS = 10_000;
export const DEFAULT_INPUT_SCHEMA_MAX_BYTES = 16_000;

export interface ToolName {
	name: string;
	namespace?: string;
}
export interface ToolDefinition {
	name: string;
	tool_name: ToolName;
	description: string;
	kind: "function" | "freeform";
	input_schema?: unknown;
	input_schema_max_bytes?: number;
	output_schema?: unknown;
}
export interface NamespaceDescription {
	name: string;
	description: string;
}
export interface ExecDefinition {
	key: string;
	description: string;
}
/** openai_models.rs CodeModeToolMessages (the exec/guidance/preamble fields description.rs reads). */
export interface CodeModeToolMessages {
	exec?: { description?: string };
	deferred_nested_tools_guidance?: string;
	mcp_typescript_preamble?: string;
}

/** description.rs build_exec_tool_description_and_definitions. */
export function buildExecToolDescriptionAndDefinitions(
	enabledTools: ToolDefinition[],
	namespaceDescriptions: Record<string, NamespaceDescription>,
	defaultExecYieldTimeMs: number,
	codeModeOnly: boolean,
	imageDetailVisibility: "visible" | "hidden",
	deferredToolDiscovery: "catalog" | "ranked_search",
	incrementalExecEnabled: boolean,
	messages?: CodeModeToolMessages,
): [string, ExecDefinition[]] {
	const sections: string[] = [];
	const imageHelper = imageDetailVisibility === "visible" ? LEGACY_IMAGE_HELPER_DESCRIPTION : UNIFIED_IMAGE_HELPER_DESCRIPTION;
	const description = (messages?.exec?.description ?? EXEC_DESCRIPTION_TEMPLATE)
		.replaceAll("{{ default_exec_yield_time_ms }}", () => String(defaultExecYieldTimeMs))
		.replaceAll("{{ image_helper }}", () => imageHelper);
	if (description !== "") sections.push(description);
	const defaultGuidance = deferredToolDiscovery === "ranked_search" && !codeModeOnly ? `${DEFERRED_NESTED_TOOLS_GUIDANCE}\n\n${TOOL_SEARCH_GUIDANCE}` : DEFERRED_NESTED_TOOLS_GUIDANCE;
	const guidance = messages?.deferred_nested_tools_guidance ?? defaultGuidance;
	if (guidance !== "") sections.push(guidance);
	if (!codeModeOnly) return [sections.join("\n\n"), []];

	const preamble = messages?.mcp_typescript_preamble ?? MCP_TYPESCRIPT_PREAMBLE;
	if (preamble !== "") sections.push(`Shared MCP Types:\n\`\`\`ts\n${preamble}\n\`\`\``);

	const entries: ExecDefinition[] = [];
	if (enabledTools.length > 0) {
		let currentNamespace: string | undefined;
		const seenNamespaces = new Set<string>();
		const toolSections: string[] = [];
		for (const tool of enabledTools) {
			const nested = renderCodeModeSampleForDefinition(tool);
			const ns = tool.tool_name.namespace === undefined ? undefined : namespaceDescriptions[tool.tool_name.namespace];
			const nextNamespace = ns?.name;
			if (ns) {
				const text = ns.description.trim();
				if (text !== "") {
					const newEntry = incrementalExecEnabled && !seenNamespaces.has(ns.name);
					if (newEntry) seenNamespaces.add(ns.name);
					const newGroup = nextNamespace !== currentNamespace;
					const section = `## ${ns.name}\n${text}`;
					if (newEntry) entries.push({ key: `Namespace instructions: ${ns.name}`, description: section });
					if (newGroup) toolSections.push(section);
				}
			}
			currentNamespace = nextNamespace;

			const globalName = normalizeCodeModeIdentifier(tool.name);
			const heading = globalName === tool.name ? `### \`${globalName}\`` : `### \`${globalName}\` (\`${tool.name}\`)`;
			const section = nested.trim() === "" ? heading : `${heading}\n${nested.trim()}`;
			if (incrementalExecEnabled) entries.push({ key: `Tool: tools.${globalName}`, description: section });
			toolSections.push(section);
		}
		sections.push(toolSections.join("\n\n"));
	}
	return [sections.join("\n\n"), entries];
}

/** wait_spec.rs create_wait_tool: the bundled description. */
export function waitToolDescription(): string {
	return `Waits on a yielded \`exec\` cell and returns new output or completion.\n${WAIT_DESCRIPTION_TEMPLATE.trim()}`;
}

/** wait_spec.rs create_wait_tool: the bundled parameters (BTreeMap order) without `terminate` and `yield_time_ms`,
 *  which C/D's wait does not have (prompts/codex/PROVENANCE.md). */
export function waitToolParameters(): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			cell_id: { type: "string", description: "Identifier of the running exec cell." },
			max_tokens: { type: "number", description: "Output token budget for this wait call. Defaults to 10000 tokens." },
		},
		required: ["cell_id"],
		additionalProperties: false,
	};
}

export function normalizeCodeModeIdentifier(toolKey: string): string {
	let out = "";
	let index = 0;
	for (const ch of toolKey) {
		const valid = index === 0 ? /^[A-Za-z_$]$/.test(ch) : /^[A-Za-z0-9_$]$/.test(ch);
		out += valid ? ch : "_";
		index++;
	}
	return out === "" ? "_" : out;
}

/** description.rs augment_tool_definition: Legacy catalog, the declaration appended to the description. */
export function augmentToolDefinition(definition: ToolDefinition): ToolDefinition {
	return definition.name === "exec" ? definition : { ...definition, description: renderCodeModeSampleForDefinition(definition) };
}

export function renderCodeModeSample(description: string, toolName: string, inputName: string, inputType: string, outputType: string): string {
	const declaration = `declare const tools: { ${normalizeCodeModeIdentifier(toolName)}(${inputName}: ${inputType}): Promise<${outputType}>; };`;
	return `${description}\n\nexec tool declaration:\n\`\`\`ts\n${declaration}\n\`\`\``;
}

function renderCodeModeSampleForDefinition(d: ToolDefinition): string {
	const inputName = d.kind === "function" ? "args" : "input";
	const inputType =
		d.kind === "freeform"
			? "string"
			: d.input_schema === undefined
				? "unknown"
				: renderJsonSchemaToTypescript(d.input_schema, d.input_schema_max_bytes ?? DEFAULT_INPUT_SCHEMA_MAX_BYTES);
	const structured = mcpStructuredContentSchema(d.output_schema);
	let outputType: string;
	if (structured !== undefined) {
		const t = renderJsonSchemaToTypescript(structured);
		outputType = t === "unknown" ? "CallToolResult" : `CallToolResult<${t}>`;
	} else {
		outputType = d.output_schema === undefined ? "unknown" : renderJsonSchemaToTypescript(d.output_schema);
	}
	return renderCodeModeSample(d.description, d.name, inputName, inputType, outputType);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (m: Record<string, unknown>, k: string) => Object.hasOwn(m, k);
const typeIs = (v: unknown, t: string) => isObj(v) && v.type === t;

function mcpStructuredContentSchema(outputSchema: unknown): unknown {
	const properties = isObj(outputSchema) ? outputSchema.properties : undefined;
	if (!isObj(properties) || !isObj(properties.content) || properties.content.type !== "array") return undefined;
	if (!typeIs(properties.content.items, "object") || !typeIs(properties.isError, "boolean") || !typeIs(properties._meta, "object")) return undefined;
	return has(properties, "structuredContent") ? properties.structuredContent : true;
}

// ---- json_schema_types.rs ----

const MAX_LOCAL_REF_EXPANSIONS_PER_PATH = 2;
const MAX_TOTAL_LOCAL_REF_EXPANSIONS = 32;
const RENDER_WORK_MULTIPLIER = 4;
const RENDERABLE_KEYWORDS = ["const", "enum", "anyOf", "oneOf", "allOf", "type", "properties", "additionalProperties", "required", "items", "prefixItems"];
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

export function renderJsonSchemaToTypescript(schema: unknown, maxBytes = DEFAULT_INPUT_SCHEMA_MAX_BYTES): string {
	const rendered = new SchemaRenderer(schema, maxBytes).render(schema);
	return bytes(rendered) > maxBytes ? "unknown" : rendered;
}

export class SchemaRenderer {
	readonly root: unknown;
	nestedSchemaResourceDepth = 0;
	activeLocalRefExpansions = new Map<string, number>();
	remainingLocalRefExpansions = MAX_TOTAL_LOCAL_REF_EXPANSIONS;
	remainingRenderWorkBytes: number;
	renderWorkBudgetExhausted = false;

	constructor(root: unknown, maxBytes: number) {
		this.root = root;
		this.remainingRenderWorkBytes = maxBytes * RENDER_WORK_MULTIPLIER;
	}

	render(schema: unknown): string {
		if (this.renderWorkBudgetExhausted) return "unknown";
		// A nested `$id` starts a new schema resource; fragment refs below it are left unresolved.
		const enters = schema !== this.root && isObj(schema) && has(schema, "$id");
		if (enters) this.nestedSchemaResourceDepth++;
		const rendered = schema === true ? "unknown" : schema === false ? "never" : isObj(schema) ? this.renderMap(schema) : "unknown";
		if (enters) this.nestedSchemaResourceDepth--;
		return this.consume(bytes(rendered)) ? rendered : "unknown";
	}

	private renderMap(map: Record<string, unknown>): string {
		if (this.renderWorkBudgetExhausted) return "unknown";
		if (has(map, "$ref")) return this.renderRef(map);
		if (has(map, "const")) return this.renderLiteral(map.const);
		if (Array.isArray(map.enum)) {
			const out: string[] = [];
			for (const value of map.enum) {
				const literal = this.renderLiteral(value);
				if (this.renderWorkBudgetExhausted || !this.consume(bytes(literal))) return "unknown";
				out.push(literal);
			}
			if (out.length) return out.join(" | ");
		}
		for (const key of ["anyOf", "oneOf"]) {
			const variants = map[key];
			if (!Array.isArray(variants)) continue;
			const out: string[] = [];
			for (const variant of variants) {
				if (this.renderWorkBudgetExhausted) return "unknown";
				out.push(this.render(variant));
			}
			if (out.length) return out.join(" | ");
		}
		if (Array.isArray(map.allOf)) {
			const out: string[] = [];
			for (const variant of map.allOf) {
				if (this.renderWorkBudgetExhausted) return "unknown";
				const r = this.render(variant);
				out.push(r.includes(" | ") ? `(${r})` : r);
			}
			if (out.length) return out.join(" & ");
		}
		if (has(map, "type")) {
			const t = map.type;
			if (Array.isArray(t)) {
				const out: string[] = [];
				for (const x of t) {
					if (typeof x !== "string") continue;
					if (this.renderWorkBudgetExhausted) return "unknown";
					out.push(this.renderTypeKeyword(map, x));
				}
				if (out.length) return out.join(" | ");
			}
			if (typeof t === "string") return this.renderTypeKeyword(map, t);
		}
		if (has(map, "properties") || has(map, "additionalProperties") || has(map, "required")) return this.renderObject(map);
		if (has(map, "items") || has(map, "prefixItems")) return this.renderArray(map);
		return "unknown";
	}

	private renderRef(map: Record<string, unknown>): string {
		let referenced: string | undefined;
		const pointer = this.nestedSchemaResourceDepth > 0 || typeof map.$ref !== "string" ? undefined : localJsonPointer(map.$ref);
		if (pointer !== undefined) {
			const active = this.activeLocalRefExpansions.get(pointer) ?? 0;
			if (active >= MAX_LOCAL_REF_EXPANSIONS_PER_PATH || this.remainingLocalRefExpansions === 0) {
				referenced = "unknown";
			} else {
				const target = pointer === "" ? this.root : resolvePointer(this.root, pointer);
				if (target !== undefined) {
					this.remainingLocalRefExpansions--;
					this.activeLocalRefExpansions.set(pointer, active + 1);
					referenced = this.render(target);
					if (active === 0) this.activeLocalRefExpansions.delete(pointer);
					else this.activeLocalRefExpansions.set(pointer, active);
				}
			}
		}
		const referencedType = referenced ?? "unknown";
		if (this.renderWorkBudgetExhausted) return "unknown";
		const siblings = Object.fromEntries(Object.entries(map).filter(([k]) => k !== "$ref" && k !== "$defs" && k !== "definitions"));
		if (!RENDERABLE_KEYWORDS.some((k) => has(siblings, k))) return referencedType;
		const siblingType = this.renderMap(siblings);
		if (referencedType === "unknown") return siblingType;
		if (siblingType === "unknown") return referencedType;
		return `(${referencedType}) & (${siblingType})`;
	}

	private renderTypeKeyword(map: Record<string, unknown>, t: string): string {
		switch (t) {
			case "string":
			case "boolean":
			case "null":
				return t;
			case "number":
			case "integer":
				return "number";
			case "array":
				return this.renderArray(map);
			case "object":
				return this.renderObject(map);
			default:
				return "unknown";
		}
	}

	private renderArray(map: Record<string, unknown>): string {
		if (has(map, "items")) {
			const itemType = this.render(map.items);
			return this.renderWorkBudgetExhausted ? "unknown" : `Array<${itemType}>`;
		}
		if (Array.isArray(map.prefixItems)) {
			const types: string[] = [];
			for (const item of map.prefixItems) {
				if (this.renderWorkBudgetExhausted) return "unknown";
				types.push(this.render(item));
			}
			if (types.length) return `[${types.join(", ")}]`;
		}
		return "unknown[]";
	}

	private appendAdditionalPropertiesLine(lines: string[], map: Record<string, unknown>, properties: Record<string, unknown>, prefix: string): boolean {
		if (has(map, "additionalProperties")) {
			const ap = map.additionalProperties;
			const t = ap === true ? "unknown" : ap === false ? undefined : this.render(ap);
			if (t !== undefined) return this.pushLine(lines, `${prefix}[key: string]: ${t};`);
		} else if (Object.keys(properties).length === 0) {
			return this.pushLine(lines, `${prefix}[key: string]: unknown;`);
		}
		return true;
	}

	private renderObjectProperty(name: string, value: unknown, required: string[]): string {
		if (bytes(name) > this.remainingRenderWorkBytes) {
			this.renderWorkBudgetExhausted = true;
			return "unknown";
		}
		const optional = required.includes(name) ? "" : "?";
		const propertyName = normalizeCodeModeIdentifier(name) === name ? name : JSON.stringify(name);
		const propertyType = this.render(value);
		return this.renderWorkBudgetExhausted ? "unknown" : `${propertyName}${optional}: ${propertyType};`;
	}

	private renderObject(map: Record<string, unknown>): string {
		const required = Array.isArray(map.required) ? map.required.filter((x): x is string => typeof x === "string") : [];
		const properties = isObj(map.properties) ? map.properties : {};
		const sorted = Object.entries(properties).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		const description = (v: unknown) => (isObj(v) && typeof v.description === "string" ? v.description : undefined);
		if (sorted.some(([, v]) => !!description(v))) {
			const lines: string[] = [];
			if (!this.pushLine(lines, "{")) return "unknown";
			for (const [name, value] of sorted) {
				// Rust str::lines(): split on \n, drop a trailing \r.
				const commentLines = (description(value) ?? "").split("\n").map((l) => l.replace(/\r$/, "").trim()).filter((l) => l !== "");
				for (const line of commentLines) {
					if (bytes(line) + 5 > this.remainingRenderWorkBytes || !this.pushLine(lines, `  // ${line}`)) return "unknown";
				}
				const property = this.renderObjectProperty(name, value, required);
				if (this.renderWorkBudgetExhausted || !this.pushLine(lines, `  ${property}`)) return "unknown";
			}
			if (!this.appendAdditionalPropertiesLine(lines, map, properties, "  ") || !this.pushLine(lines, "}")) return "unknown";
			return lines.join("\n");
		}
		const lines: string[] = [];
		for (const [name, value] of sorted) {
			const property = this.renderObjectProperty(name, value, required);
			if (this.renderWorkBudgetExhausted || !this.pushLine(lines, property)) return "unknown";
		}
		if (!this.appendAdditionalPropertiesLine(lines, map, properties, "")) return "unknown";
		return lines.length === 0 ? "{}" : `{ ${lines.join(" ")} }`;
	}

	private renderLiteral(value: unknown): string {
		if (literalUpperBound(value) > this.remainingRenderWorkBytes) {
			this.renderWorkBudgetExhausted = true;
			return "unknown";
		}
		return JSON.stringify(value) ?? "unknown";
	}

	private consume(n: number): boolean {
		if (n > this.remainingRenderWorkBytes) {
			this.renderWorkBudgetExhausted = true;
			return false;
		}
		this.remainingRenderWorkBytes -= n;
		return true;
	}

	private pushLine(lines: string[], line: string): boolean {
		if (!this.consume(bytes(line))) return false;
		lines.push(line);
		return true;
	}
}

function literalUpperBound(v: unknown): number {
	if (v === null) return 4;
	if (v === false) return 5;
	if (v === true) return 4;
	if (typeof v === "number") return String(v).length;
	if (typeof v === "string") return bytes(v) * 6 + 2;
	if (Array.isArray(v)) return v.reduce((n: number, x) => n + 1 + literalUpperBound(x), 2);
	if (isObj(v)) return Object.entries(v).reduce((n, [k, x]) => n + 4 + bytes(k) * 6 + literalUpperBound(x), 2);
	return 0;
}

function localJsonPointer(reference: string): string | undefined {
	if (!reference.startsWith("#")) return undefined;
	const raw = Buffer.from(reference.slice(1), "utf8");
	const out: number[] = [];
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] !== 0x25) {
			out.push(raw[i]);
			continue;
		}
		const hex = raw.subarray(i + 1, i + 3).toString("latin1");
		if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
		out.push(Number.parseInt(hex, 16));
		i += 2;
	}
	let pointer: string;
	try {
		pointer = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(out));
	} catch {
		return undefined;
	}
	return pointer === "" || pointer.startsWith("/") ? pointer : undefined;
}

/** serde_json Value::pointer (RFC 6901). */
function resolvePointer(root: unknown, pointer: string): unknown {
	let target = root;
	for (const raw of pointer.split("/").slice(1)) {
		const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
		if (isObj(target)) target = has(target, token) ? target[token] : undefined;
		else if (Array.isArray(target)) target = /^(0|[1-9][0-9]*)$/.test(token) ? target[Number(token)] : undefined;
		else return undefined;
		if (target === undefined) return undefined;
	}
	return target;
}

// ---- description.rs parse_exec_source ----

const MAX_JS_SAFE_INTEGER = 2 ** 53 - 1;
export type ParsedExecSource = { ok: true; code: string; yield_time_ms?: number; max_output_tokens?: number } | { ok: false; error: string };

export function parseExecSource(input: string): ParsedExecSource {
	if (input.trim() === "") {
		return { ok: false, error: 'exec expects raw JavaScript source text (non-empty). Provide JS only, optionally with first-line `// @exec: {"max_output_tokens": 1000}`.' }; // S4 applied, as in the description
	}
	const nl = input.indexOf("\n");
	const firstLine = nl === -1 ? input : input.slice(0, nl);
	const rest = nl === -1 ? "" : input.slice(nl + 1);
	const trimmed = firstLine.trimStart();
	if (!trimmed.startsWith(CODE_MODE_PRAGMA_PREFIX)) return { ok: true, code: input };
	const pragma = trimmed.slice(CODE_MODE_PRAGMA_PREFIX.length);
	if (rest.trim() === "") return { ok: false, error: "exec pragma must be followed by JavaScript source on subsequent lines" };
	const notObject = "exec pragma must be a JSON object with supported fields `yield_time_ms` and `max_output_tokens`";
	const directive = pragma.trim();
	if (directive === "") return { ok: false, error: notObject };
	let value: unknown;
	try {
		value = JSON.parse(directive);
	} catch (err) {
		// serde_json's syntax-error text is not reproduced; JSON.parse's message stands in (a documented deviation).
		return { ok: false, error: `exec pragma must be valid JSON with supported fields \`yield_time_ms\` and \`max_output_tokens\`: ${(err as Error).message}` };
	}
	if (!isObj(value)) return { ok: false, error: notObject };
	for (const key of Object.keys(value)) {
		if (key !== "yield_time_ms" && key !== "max_output_tokens") return { ok: false, error: `exec pragma only supports \`yield_time_ms\` and \`max_output_tokens\`; got \`${key}\`` };
	}
	const parsed: { yield_time_ms?: number; max_output_tokens?: number } = {};
	for (const [key, v] of Object.entries(value) as ["yield_time_ms" | "max_output_tokens", unknown][]) {
		if (v === null) continue; // Option::None
		const unexpected = serdeUnexpected(v, key === "yield_time_ms" ? "u64" : "usize");
		if (unexpected) return { ok: false, error: `exec pragma fields \`yield_time_ms\` and \`max_output_tokens\` must be non-negative safe integers: ${unexpected}` };
		parsed[key] = v as number;
	}
	if (parsed.yield_time_ms !== undefined && parsed.yield_time_ms > MAX_JS_SAFE_INTEGER) return { ok: false, error: "exec pragma field `yield_time_ms` must be a non-negative safe integer" };
	if (parsed.max_output_tokens !== undefined && parsed.max_output_tokens > MAX_JS_SAFE_INTEGER) return { ok: false, error: "exec pragma field `max_output_tokens` must be a non-negative safe integer" };
	return { ok: true, code: rest, ...parsed };
}

/** serde's message for a JSON value that is not an unsigned integer, or undefined when it is one. */
function serdeUnexpected(v: unknown, expected: string): string | undefined {
	if (typeof v === "number") {
		if (!Number.isInteger(v)) return `invalid type: floating point \`${v}\`, expected ${expected}`;
		return v < 0 ? `invalid value: integer \`${v}\`, expected ${expected}` : undefined;
	}
	if (typeof v === "string") return `invalid type: string ${JSON.stringify(v)}, expected ${expected}`;
	if (typeof v === "boolean") return `invalid type: boolean \`${v}\`, expected ${expected}`;
	return `invalid type: ${Array.isArray(v) ? "sequence" : "map"}, expected ${expected}`;
}

// ---- output.rs / mod.rs ----

export type OutcomeKind = "yielded" | "terminated" | "completed";

/** mod.rs format_script_status. */
export function scriptStatus(kind: OutcomeKind, cellId: string, errorText: string | undefined): string {
	if (kind === "yielded") return `Script running with cell ID ${cellId}`;
	if (kind === "terminated") return "Script terminated";
	return errorText === undefined ? "Script completed" : "Script failed";
}

/** output.rs CodeModeToolOutput::new: the header item, wall time = the host-measured duration rounded to 0.1 s. */
export function outputHeader(status: string, hostDurationNs: number): string {
	const seconds = Math.round((hostDurationNs / 1e9) * 10) / 10;
	return `${status}\nWall time ${seconds.toFixed(1)} seconds\nOutput:\n`;
}
