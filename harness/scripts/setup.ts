// Step 0: pin pi, vendor the Codex host, create the Python kernel venv, then run the three checkpoints.
// Idempotent: every step skips work whose output already exists and verifies it instead.
// Usage: node scripts/setup.ts
import { spawn, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";

const HARNESS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RVC = resolve(HARNESS, "..");
const UPSTREAM = join(RVC, "upstream");
const PI_COMMIT = "b09d0d907fba537d313224935dfdb220e2750ca4";
const PI_VENDOR = join(HARNESS, "vendor", "pi-b09d0d9");
const CODEX_VENDOR = join(HARNESS, "vendor", "codex", "0.173.0");
const CODEX_TAG_COMMIT = "fcff6f6317b59220fa4a928b10c8f75cc706960d"; // rust-v0.173.0
const CODEX_HOST_SRC = join(process.env.USERPROFILE ?? "", ".codex", "packages", "standalone", "releases", "0.173.0-x86_64-pc-windows-msvc");
const CODEX_FILES = [
	"LICENSE",
	"NOTICE",
	"codex-rs/code-mode-protocol/src/grpc/codex.code_mode.v1.proto",
	"codex-rs/code-mode-protocol/src/description.rs",
	"codex-rs/code-mode-protocol/src/description_override_tests.rs",
	"codex-rs/code-mode-protocol/src/json_schema_types.rs",
	"codex-rs/code-mode-protocol/src/json_schema_types_tests.rs",
	"codex-rs/code-mode-protocol/src/lib.rs",
	"codex-rs/code-mode-protocol/src/runtime.rs",
	"codex-rs/core/src/tools/code_mode/execute_spec.rs",
	"codex-rs/core/src/tools/code_mode/wait_spec.rs",
	"codex-rs/core/src/tools/code_mode/output.rs",
	"codex-rs/core/src/tools/code_mode/mod.rs",
	"codex-rs/utils/output-truncation/src/lib.rs",
	"codex-rs/utils/string/src/truncate.rs",
];
const KERNEL = join(HARNESS, ".kernel");
const KERNEL_PY = join(KERNEL, "Scripts", "python.exe");
const RUNTIME_SRC = join(UPSTREAM, "unharnessed", "unharnessed-runtime");

const run = (cmd: string, args: string[], opts: ExecFileSyncOptions = {}) =>
	execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts }) as string;
const npmCli = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const npm = (args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) =>
	run(process.execPath, [npmCli, ...args], { cwd, stdio: "inherit", env });
const sha = (alg: "sha256" | "sha512", path: string) => createHash(alg).update(readFileSync(path));
const step = (name: string) => console.log(`\n== ${name}`);

/** pi has no npm release at b09d0d9 (1.8.0 is from 2026-12-03), so build the commit and pack it with pi's own tooling. */
function pinPi(): void {
	step("pin pi");
	const manifestPath = join(PI_VENDOR, "manifest.json");
	if (!existsSync(manifestPath)) buildPiArtifacts();
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		source: { commit: string };
		packages: { name: string; tarball: string; integrity: string }[];
	};
	if (manifest.source.commit !== PI_COMMIT) throw new Error(`artifact set is from ${manifest.source.commit}, expected ${PI_COMMIT}`);
	const pkg = JSON.parse(readFileSync(join(HARNESS, "package.json"), "utf8"));
	for (const p of manifest.packages) {
		const integrity = `sha512-${sha("sha512", join(PI_VENDOR, p.tarball)).digest("base64")}`;
		if (integrity !== p.integrity) throw new Error(`integrity mismatch for ${p.tarball}`);
		if (pkg.overrides?.[p.name] !== `file:./vendor/pi-b09d0d9/${p.tarball}`) throw new Error(`package.json does not pin ${p.name} to ${p.tarball}`);
	}
	console.log(`${manifest.packages.length} tarballs verified against manifest and package.json`);
	if (!existsSync(join(HARNESS, "node_modules", "@earendil-works", "pi-coding-agent"))) npm(["install", "--ignore-scripts", "--no-audit", "--no-fund"], HARNESS);
}

// npm workspaces need symlinks, which F: (exFAT) cannot hold, so the build runs in the NTFS temp directory.
function buildPiArtifacts(): void {
	const build = join(tmpdir(), "rvc-pi-b09d0d9");
	rmSync(build, { recursive: true, force: true });
	mkdirSync(build, { recursive: true });
	const tar = join(tmpdir(), "rvc-pi-b09d0d9.tar");
	run("git", ["-C", join(UPSTREAM, "pi"), "-c", `safe.directory=${join(UPSTREAM, "pi").replaceAll("\\", "/")}`, "archive", "--format=tar", "-o", tar, PI_COMMIT]);
	run("tar", ["-xf", tar, "-C", build]);
	npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund"], build);
	const source = { commit: PI_COMMIT, dirty: false, method: "git archive of upstream/pi" };
	const script = `import('./scripts/package-artifacts.mjs').then(m => m.produceArtifactSet({repoRoot: '.', outDir: '.artifacts/b09d0d9', force: true, source: ${JSON.stringify(source)}}))`;
	run(process.execPath, ["-e", script], { cwd: build, stdio: "inherit", env: { ...process.env, npm_execpath: npmCli } });
	mkdirSync(PI_VENDOR, { recursive: true });
	cpSync(join(build, ".artifacts", "b09d0d9"), PI_VENDOR, { recursive: true });
	console.log("built new tarballs; their hashes differ from earlier builds (the catalog is fetched at build time), so re-pin package.json from manifest.json");
}

function vendorCodex(): void {
	step("vendor Codex host 0.173.0");
	const exe = join(CODEX_VENDOR, "codex-code-mode-host.exe");
	const sums = join(CODEX_VENDOR, "SHA256SUMS");
	if (!existsSync(exe)) {
		const meta = JSON.parse(readFileSync(join(CODEX_HOST_SRC, "codex-package.json"), "utf8"));
		if (meta.version !== "0.173.0") throw new Error(`installed Codex is ${meta.version}`);
		mkdirSync(join(CODEX_VENDOR, "src"), { recursive: true });
		copyFileSync(join(CODEX_HOST_SRC, "bin", "codex-code-mode-host.exe"), exe);
		for (const p of CODEX_FILES) {
			const out = join(CODEX_VENDOR, "src", p);
			mkdirSync(dirname(out), { recursive: true });
			run("curl", ["-sSfL", "-o", out, `https://raw.githubusercontent.com/openai/codex/${CODEX_TAG_COMMIT}/${p}`]);
		}
		copyFileSync(join(CODEX_VENDOR, "src", "LICENSE"), join(CODEX_VENDOR, "LICENSE"));
		copyFileSync(join(CODEX_VENDOR, "src", "NOTICE"), join(CODEX_VENDOR, "NOTICE"));
		const lines = [`${sha("sha256", exe).digest("hex")} *codex-code-mode-host.exe`, ...CODEX_FILES.map((p) => `${sha("sha256", join(CODEX_VENDOR, "src", p)).digest("hex")} *./${p}`)];
		writeFileSync(sums, `${lines.join("\n")}\n`);
		// Read-only diff against the 06767c1 clone; git diff --no-index never writes to either side.
		const patch = CODEX_FILES.map((p) => {
			try {
				return run("git", ["diff", "--no-index", join(UPSTREAM, "codex", p), join(CODEX_VENDOR, "src", p)]);
			} catch (e) {
				return (e as { stdout: string }).stdout; // exit 1 means "differs"
			}
		}).join("");
		writeFileSync(join(CODEX_VENDOR, "diff_vs_06767c1.patch"), patch);
	}
	const expected = readFileSync(sums, "utf8").split("\n")[0].split(" ")[0];
	const actual = sha("sha256", exe).digest("hex");
	if (actual !== expected) throw new Error(`host sha256 ${actual} does not match SHA256SUMS ${expected}`);
	console.log(`host sha256 ${actual} (matches SHA256SUMS)`);
}

function kernelVenv(): void {
	step("python kernel venv");
	if (!existsSync(KERNEL_PY)) {
		run("uv", ["python", "install", "3.11"], { stdio: "inherit" });
		run("uv", ["venv", KERNEL, "--python", "3.11", "--seed"], { stdio: "inherit" });
		// Non-editable: uv builds a wheel in its own temp dir and never writes into the upstream clone.
		run("uv", ["pip", "install", "--python", KERNEL_PY, RUNTIME_SRC], { stdio: "inherit" });
	}
	const dirty = run("git", ["-C", join(UPSTREAM, "unharnessed"), "-c", `safe.directory=${join(UPSTREAM, "unharnessed").replaceAll("\\", "/")}`, "status", "--porcelain", "--ignored"]);
	if (dirty.trim()) throw new Error(`upstream/unharnessed is not clean:\n${dirty}`);
	console.log(run("uv", ["pip", "freeze", "--python", KERNEL_PY]).trim());
	console.log("upstream/unharnessed: git status clean (including ignored files)");
}

function checkpointModels(): void {
	step("checkpoint 1: pi --offline --list-models");
	const cli = join(HARNESS, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	// list-models shows only models with credentials; the dummy key is never sent anywhere (offline, no request).
	const out = run(process.execPath, [cli, "--offline", "--agent-dir", join(HARNESS, "agent-dir"), "--list-models"], {
		env: { ...process.env, ANTHROPIC_API_KEY: "listing-only-no-request" },
	});
	const rows = out.split("\n").filter((l) => /^(provider|scripted|anthropic\s+claude-(haiku|sonnet)-5-5\s)/.test(l));
	console.log(rows.join("\n"));
	if (!rows.some((l) => l.startsWith("scripted") && l.includes("dtc-A")) || !rows.some((l) => l.includes("claude-haiku-5-5"))) {
		throw new Error("scripted models or claude-haiku-5-5 missing from --list-models");
	}
}

/** gRPC over the host's stdio: h2c with prior knowledge, standard 5-byte framing (codex_code_mode.md Q4). */
async function checkpointHost(): Promise<void> {
	step("checkpoint 2: codex-code-mode-host OpenSession");
	const root = protobuf.loadSync(join(CODEX_VENDOR, "src", "codex-rs", "code-mode-protocol", "src", "grpc", "codex.code_mode.v1.proto"));
	const OpenSessionRequest = root.lookupType("codex.code_mode.v1.OpenSessionRequest");
	const SessionEvent = root.lookupType("codex.code_mode.v1.SessionEvent");
	const child = spawn(join(CODEX_VENDOR, "codex-code-mode-host.exe"), ["--listen", "grpc+stdio://"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const duplex = new Duplex({ read() {}, write: (chunk, _enc, cb) => void child.stdin.write(chunk, cb) });
	child.stdout.on("data", (d: Buffer) => duplex.push(d));
	const session = http2.connect("http://code-mode-host", { createConnection: () => duplex });
	const body = OpenSessionRequest.encode({ outputTruncation: 2, maxPendingDelegateCalls: 4096, heartbeatIntervalS: 0 }).finish();
	const frame = Buffer.alloc(5 + body.length);
	frame.writeUInt32BE(body.length, 1);
	Buffer.from(body).copy(frame, 5);
	const event = await new Promise<unknown>((ok, fail) => {
		const timer = setTimeout(() => fail(new Error("no SessionEvent within 10 s")), 10_000);
		const req = session.request({ ":method": "POST", ":path": "/codex.code_mode.v1.CodeModeHost/OpenSession", "content-type": "application/grpc", te: "trailers" });
		let buf = Buffer.alloc(0);
		req.on("data", (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			if (buf.length < 5 || buf.length < 5 + buf.readUInt32BE(1)) return;
			clearTimeout(timer);
			ok(SessionEvent.decode(buf.subarray(5, 5 + buf.readUInt32BE(1))).toJSON());
			req.close();
		});
		req.end(frame);
	});
	// The OpenSession stream never ends on its own, so drop the connection without further writes, then the host.
	session.destroy();
	child.kill();
	console.log(`first SessionEvent: ${JSON.stringify(event)}`);
	if (!(event as { opened?: unknown }).opened) throw new Error("first SessionEvent is not `opened`");
}

async function checkpointKernel(): Promise<void> {
	step("checkpoint 3: python -m rlm.repl ready");
	const child = spawn(KERNEL_PY, ["-m", "rlm.repl"], {
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
		env: { ...process.env, UNHARNESSED_KERNEL_OWNER_PID: String(process.pid) },
	});
	const first = await new Promise<string>((ok, fail) => {
		const timer = setTimeout(() => fail(new Error("no ready event within 30 s")), 30_000);
		let buf = "";
		child.stdout.on("data", (d: Buffer) => {
			buf += d.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				clearTimeout(timer);
				ok(buf.slice(0, nl));
			}
		});
	});
	child.stdin.end(`${JSON.stringify({ type: "shutdown", id: "setup" })}\n`);
	await new Promise((ok) => child.on("exit", ok));
	console.log(first);
	const ready = JSON.parse(first);
	if (ready.event !== "ready" || ready.protocol !== 3) throw new Error("kernel did not report ready with protocol 3");
}

pinPi();
vendorCodex();
kernelVenv();
checkpointModels();
await checkpointHost();
await checkpointKernel();
console.log("\nsetup complete");
