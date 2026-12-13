<!-- The Codex variant's addendum parts (installSession appends the submit line): the code-mode interface, the condition
     paragraph, and C's refusal of exec and submit while a script is paused. Also C/D's restatement of a pending pause
     after a compaction has summarized away the result that showed it. Codex's base instructions carry no Code Mode
     guidance (all of it is in the exec/wait descriptions), so these only map the episode's tools onto Code Mode and state each
     condition. See PROVENANCE.md. -->
<!-- interface -->
You act by calling the `exec` tool with JavaScript code. The tools for the task are available only inside `exec`, on the global `tools` object; the `exec` description declares each one. Each `exec` runs one script in a fresh isolate: variables do not carry over to the next `exec`, and values saved with `store` carry over once the script has completed or failed. {FAILURE}

Keep in mind that each tool call is a round trip: steps that do not need a result you have not seen yet can go in one call. For any task that requires multiple tool calls, data processing, or computation, you should write a JavaScript program that chains the calls, rather than calling tools one at a time.

<!-- failure -->
A nested tool call that fails rejects with the tool's error text.

<!-- failure-ptc -->
A nested tool call that fails does not reject: it resolves to JSON text with an `error` field holding the tool's error text.

<!-- protocol-B -->
`exec` returns only when the script has finished, with its status and what it output with `text()` and the other output helpers; the results of nested tool calls reach you only if the script outputs them. Replanning is not allowed: once a script has started, you cannot observe, change, replace or stop it.

<!-- protocol-E -->
`exec` returns only when the script has finished, with its status and what it output with `text()` and the other output helpers, followed by every tool call it made, in order, with its arguments and result. Replanning is not allowed: once a script has started, you cannot observe, change, replace or stop it.

<!-- protocol-C -->
A script pauses after every tool call, once the call has run, and shows that call with its arguments and result: `exec` or `wait` returns `Script running with cell ID ...`, the script's new output, and the call. You must continue the script at every pause by calling `wait` with that `cell_id`. Do not work out answers by hand from the results shown at pauses: the script's code processes them once you continue it. Replanning is not allowed: once a script has started, you cannot change, replace or stop it.

<!-- protocol-D -->
A script pauses after every tool call, once the call has run, and shows that call with its arguments and result: `exec` or `wait` returns `Script running with cell ID ...`, the script's new output, and the call. At each pause, either continue the script by calling `wait` with that `cell_id`, or replan: call `exec` with new code. The paused script stops: its remaining code never runs, its `store` writes are discarded, and the new code runs in its place. Do not work out answers by hand from the results shown at pauses: leave that to code, by continuing the script or by replanning.

<!-- blocked-C -->
error: not executed. exec cell {CELL_ID} is paused; call wait with cell_id "{CELL_ID}" to continue it.

<!-- restate-C -->
`exec` cell {CELL_ID} is paused after tool call {INDEX}:
{CALL}
Call `wait` with cell_id "{CELL_ID}" to continue it.

<!-- restate-D -->
`exec` cell {CELL_ID} is paused after tool call {INDEX}:
{CALL}
Call `wait` with cell_id "{CELL_ID}" to continue it, or replan by calling `exec` with new code.
