// A benchmark's tools, served by its adapter (benchmarks/adapters/) over MCP stdio, as pi tool definitions. The client
// is pi's own (@earendil-works/pi-mcp); the definitions follow pi's createMcpToolDefinition
// (pi-coding-agent extensions/mcp/tools.js), with three differences:
// - no limitMcpContent: no result is cut (user decision 2026-12-09);
// - the adapter's names are used as they are;
// - an outputSchema is declared only where the server declares one, so a script gets structuredContent from those
//   tools and the text from the others (tools.ts scriptValue), not pi's whole-CallToolResult value.
// The adapter's control tool rvc__grade is never declared to the model or to a script.
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { McpClient, normalizeMcpInputSchema, StdioTransport, type Tool, toLlmContent } from "@earendil-works/pi-mcp";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Log } from "./log.ts";
import type { EpisodeSpec } from "./spec.ts";

const GRADE_TOOL = "rvc__grade";
/** One request, including `initialize`: a LOCA adapter generates its instance before it answers (about 1–2 min). */
const TIMEOUT_MS = 600_000;

export interface Adapter {
	tools: ToolDefinition<any, any>[];
	/** The benchmark's own grade of the episode (the adapter's structured result). */
	grade(answers: string[]): Promise<unknown>;
	close(): Promise<void>;
}

export async function connectAdapter(spec: EpisodeSpec, log: Log, env: Record<string, string>): Promise<Adapter> {
	const { command, args } = spec.adapter!;
	const stderr = createWriteStream(join(spec.logDir, "adapter.stderr.log"));
	const transport = new StdioTransport({ command, args, env, inheritEnv: false, onStderr: (chunk) => stderr.write(chunk) });
	const client = new McpClient({ name: "rvc-harness", version: "1", requestTimeoutMs: TIMEOUT_MS });
	const started = Date.now();
	await client.connect(transport);
	const listed = await client.listTools();
	const tools = listed.filter((t) => t.name !== GRADE_TOOL).map((t) => definition(client, t));
	if (tools.length === listed.length) throw new Error(`adapter lists no ${GRADE_TOOL}`);
	log.write("adapter_ready", { pid: transport.pid, tools: tools.length, ms: Date.now() - started });
	return {
		tools,
		async grade(answers) {
			const r = await client.callTool(GRADE_TOOL, { answers });
			return r.structuredContent ?? toLlmContent(r);
		},
		async close() {
			await client.close();
			stderr.end();
		},
	};
}

function definition(client: McpClient, tool: Tool): ToolDefinition<any, any> {
	return {
		name: tool.name,
		label: tool.name,
		description: tool.description ?? "",
		parameters: normalizeMcpInputSchema(tool.inputSchema) as any,
		...(tool.outputSchema ? { outputSchema: tool.outputSchema as any } : {}),
		async execute(_toolCallId, params, signal) {
			const r = await client.callTool(tool.name, (params ?? {}) as Record<string, unknown>, { signal });
			return {
				content: toLlmContent(r),
				details: {},
				...(tool.outputSchema && r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
				...(r.isError ? { isError: true } : {}),
			};
		},
	};
}
