<!-- The wait description of tag rust-v0.173.0 (core/src/tools/code_mode/wait_spec.rs + WAIT_DESCRIPTION_TEMPLATE) without
     the `yield_time_ms` and `terminate` lines, as C/D's wait has neither parameter, and with its yield wording replaced
     by C/D's pause (PROVENANCE.md W1-W5). B/E have no wait. -->
<!-- description -->
Waits on a paused `exec` cell and returns new output or completion.
- Use `wait` only after `exec` returns `Script running with cell ID ...`.
- `cell_id` identifies the running `exec` cell to resume.
- `max_tokens` limits how much new script output this wait call returns; the tool call shown at a pause is never cut. Defaults to 10000 tokens.
- `wait` returns only the new output since the last pause, or the final completion result for that cell.
- If the cell pauses again, `wait` returns with the same `cell_id`.
- If the cell has already finished, `wait` returns the completed result and closes the cell.
