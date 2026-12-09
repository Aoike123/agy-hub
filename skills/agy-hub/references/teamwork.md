# Parallel Waves, Worktrees & Board Collaboration

1. **Batch wave dispatch (`dispatch(tasks=[...])`)**: Split non-overlapping modules along the Responsibility Matrix and launch them in one `dispatch(tasks=[...])` call. Concurrent `workspace-write` workers are automatically isolated in dedicated Git worktrees (with dirty working-tree state synced and dependency directories linked) and constrained by `allowed_paths`.
2. **Single aggregate wait**: Run the single returned `wait_command` (`cli.mjs wait --wave <wave_id> --receipt`) once in background; it exits when the wave settles with a structured `--receipt` listing per-worker status, `changed_files`, scope violations, and output paths.
3. **Steering & board control**:
   - Use `send(name, message)` to correct a worker mid-run or ask a finished worker for targeted rework.
   - Use `board` with `action="status"` / `"read"` / `"post"` / `"stop"` to track progress, share contract notes, or halt a worker early.
4. **Downstream diff forwarding & merge**:
   - Pass `from: ["worker-1", "worker-2"]` on a downstream review task in `dispatch` so `agy-hub` automatically attaches their worktree diffs for review.
   - Once verified, call `board(action="merge", name="...")` to apply clean diffs back to the main repository (conflicts abort safely without mutating the main repo), or `board(action="discard", name="...")` to drop unwanted changes.
5. **Verification boundary**: Worktrees isolate files only—not local ports or shared state—so workers should run only assigned local typechecks and affected tests, leaving full builds, port-binding servers, and integration/E2E checks to the host after merging. Pause and report after 2 blocked or rework rounds.
