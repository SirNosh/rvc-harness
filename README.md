# RvC

A harness for comparing direct tool calling with programmatic tool calling.

The harness runs a task under a small set of configurations. Each configuration fixes what the model can see, when it sees it, and whether it can change a running program. The tool surface, the prompts, and the observation format are part of each configuration.

## Configurations

| ID | Mode | What the model does | What it sees |
|---|---|---|---|
| **A** | Direct | Calls tools one at a time | Every result in full |
| **F** | Direct | Calls tools one at a time; older results are masked and can be reopened | The most recent results in full, older ones as placeholders |
| **B** | Code | Writes a program that calls tools | Only what the program prints |
| **C** | Code | Writes a program; the program pauses after each call | Each call as it happens; the model must continue |
| **D** | Code | C, with the option to replan at a pause | Each call as it happens; continue or replace the rest |
| **E** | Code | Writes a program | The program's output, then a trace of its calls |

The code configurations run in two implementations:

- **Python** — a persistent REPL. Variables and imports survive between cells.
- **JavaScript** — a fresh isolate per script. Values persist only through explicit storage.

That gives ten configurations: **A**, **F**, **Python B–E**, and **JavaScript B–E**. The two code modes are separate implementations; the configurations are intended to be compared within a mode.

## Implementation notes

| Part | Based on / inspired by |
|---|---|
| Base agent loop, tools, provider plumbing | `pi` |
| **A** | pi's native tool-calling loop |
| **F** | SWE-agent's `last_n_observations`; Gemini CLI's tool-output masking, placeholder, and collapse; pi's `read` for retrieval |
| **Python B–E** | Unharnessed's `rlm.repl` Python code mode |
| **JavaScript B–E** | OpenAI Codex Code Mode, driven through the prebuilt V8 host |
| **C/D** pause and replan | harness-side; uses Codex's `YieldObservation` / `Wait` / `Terminate` and Unharnessed's interrupt |
| **E** trace | post-execution call log; the closest prior design is I-PTC's post-script call log |

The harness is deliberately thin around these systems. One dispatcher routes every tool call, and each configuration changes only what the model observes and what it may do next.

## Benchmarks

Adapters are included for:

- **LOCA-bench** — long-context agent tasks over mock MCP services, graded on final state.
- **PTC-Bench** (I-PTC) — simulated APIs with per-task verifiers.

The adapters serve each benchmark's tools over MCP and return the benchmark's own grade. The benchmark repositories, task data, and generated environments are not vendored here.

## Repository layout

```text
harness/src/            core session, dispatcher, tools, MCP, and the three variant entries
harness/prompts/        system prompts and tool texts
harness/scripts/        setup, episode runner, scripted checks, and port checks
harness/tasks/          a small plumbing fixture
harness/agent-dir/      provider and model configuration
benchmarks/adapters/    LOCA-bench and PTC-Bench MCP adapters
benchmarks/configs/     adapter configuration
```

## Setup

`harness/scripts/setup.ts` pins the upstream sources, vendors the Codex code-mode host, creates the Python kernel environment, and runs three checkpoints.

`harness/scripts/run-episode.ts` runs one episode from a JSON spec. `harness/scripts/smoke.ts` runs the scripted checks across the ten configurations. `benchmarks/adapters/run_adapter.sh` starts a benchmark adapter over MCP.

The upstream projects are pinned to the commits and tags in [THIRD_PARTY.md](THIRD_PARTY.md). Their sources and binaries are not committed here; `setup.ts` expects the pinned clones and the Codex standalone package to be available locally.

## Status

Research harness. The prompts and interfaces are versioned; the provenance of each implementation is recorded in [THIRD_PARTY.md](THIRD_PARTY.md).
