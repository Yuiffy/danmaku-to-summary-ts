## Start here

- Read `docs/development.md` when setup, focused tests, or the validation loop is
  relevant. Read the applicable section of `docs/architecture.md` when changing
  ownership boundaries, dependency direction, or runtime contracts.
- Use the change guide in `docs/architecture.md` when selecting an owner, then
  search that directory with `rg`. Preserve CLI paths, module exports, sidecar
  fields and sentinels.
- Prefer small changes at existing ownership boundaries. Keep decisions separate
  from filesystem/network/process IO; inject external adapters in behavior tests.
  New Node logic uses TypeScript; existing source-executed JS extractions may stay JS.
- Run a focused regression test, then `npm run verify:quick`. For cross-module,
  cross-language or release changes, finish with `npm run verify:all`.
  `npm test -- --runInBand --runTestsByPath <file.test.ts>` prepares its own workflows.
- Verification writes candidates under `build/`; it must not activate workflows,
  overwrite production `dist`, restart PM2 or operate on live queues.
  Deployment and publication are separate actions requiring task authorization.
- Never bulk-run `src/scripts/test_*`: some are live diagnostics with provider or
  publication effects. Use the test commands in `package.json`.
- When extracting a large module, retain compatibility exports and lower its frozen
  budget in `src/tools/architecture/checkArchitecture.ts`. Do not raise budgets or
  disable checks to make verification pass.
- Update the relevant maintained guide with changed contracts. Final reports state
  what changed, checks actually run, and any remaining failures or skipped coverage.

## Windows shell

- Use the shell already provided by the Codex runtime.
- Do not launch a new `pwsh.exe` or `powershell.exe` process for every command.
- Prefer commands compatible with the current Windows shell.
- Treat text files as UTF-8.

## File placement and Git hygiene

- Decide whether a new file is reusable project material before creating it.
  Tracked directories are for files intended to be maintained and shared through Git.
- Put task-specific plans, research notes, experiment/benchmark results, rollout
  reports, handover notes, downloaded pages, screenshots, API responses, and scratch
  data in the ignored `temp/<date>-<task>/` directory. Existing `tmp/<task>/` areas
  are also local-only. This applies to Markdown and JSON, not just scripts or media.
- Large video/audio working files are the exception: create a managed workspace
  under the configured recording root's `_workspaces/<task>/`, never project
  `temp/` or `tmp/`. Put only disposable media in `scratch/`; keep unique sources,
  subtitles, plans and final outputs outside it. After verifying each export and
  again after confirmed publication, remove this task's unused, reproducible
  large intermediates using the checks in `docs/clip-media-retention.md`.
  Close completed workspaces to start the seven-day minimum for remaining caches.
- Put one-off scripts tied to fixed recordings, dates, BV IDs, batches, or machine
  paths in `local-scripts/one-off-scripts/<date-or-task>/` or the task's `temp/`
  directory. Do not create them at repository root or in `src/`, `scripts/`, or `tools/`.
- Keep `docs/` and `plans/` for maintained guides, contracts, architecture decisions,
  and reusable project roadmaps. Extract durable rules into an existing guide;
  keep the individual task's evidence and execution diary in its ignored directory.
- Keep reusable code, automated regression tests, minimal intentional fixtures,
  configuration examples, and required runtime/reference assets in their existing
  tracked directories. A date in a filename alone does not make an asset disposable.
  Check callers, documentation links, and asset provenance before moving it.
- Do not make tracked code/tests depend on ignored task files. Parameterize and
  document a local helper, with appropriate tests, before promoting it to shared code.
- Before staging, inspect `git status --short`, `git diff --cached --name-status`,
  and `git ls-files -ci --exclude-standard`. Check local destinations with
  `git check-ignore -v -- <path>`. Ignore rules do not untrack existing files;
  preserve the local copy before `git rm --cached -- <path>`. Never force-add
  temporary files or rewrite history as part of routine cleanup.

## Project skills

- Reusable agent workflows live under `.agents/skills/`.
- For Sui livestream topic search, queued clipping, subtitle burning, old-recording clips, or post-stream automatic selection, read `.agents/skills/sui-clip-queue/SKILL.md` first.
- When the user names **富素材精切** or gives a Web ordinary clip ID for Codex to re-edit by hand, follow `.agents/skills/sui-clip-queue/references/rich-asset-editing.md` after that skill. Keep the original and work on a separate local preview. This request does not select the automatic precision runner or authorize publication.
- For “把 Web 标记的全部精切” or similar requests, use that same skill and its [marked batch instructions](.agents/skills/sui-clip-queue/references/rich-asset-editing.md#处理-web-待精切清单). Read `npm run --silent clips:marked` across all pages. Complete each mark only after delivering its own verified local preview. Keep blocked items marked.
- When preparing a confirmed multi-person collab with Sui, default to disabling automatic Sui-name keyword clips for the participating rooms during that event. Participants address Sui throughout the stream. Keep other streams, speaker identification, event-based highlights and explicit clip requests working. Check event scoping before the stream and report any missing event-level control. Never use a permanent room exclusion for this preference.
- For numeric candidate IDs, user-confirmed subtitle replacements, or "correct, burn and upload" requests, read the candidate command recipe in `docs/topic-event-editorial.md`. Use `clip_upload_registry.py correct --id ... --from ... --to ... --enqueue`; do not hand-edit queue JSON or run FFmpeg/ASR/upload scripts for that workflow.
