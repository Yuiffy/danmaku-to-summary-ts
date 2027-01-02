# Architecture and language policy

Start here before changing production workflows. This page describes maintained
contracts and operating procedures; task-specific reviews and measured results
belong in ignored local storage under the [file-placement rules](../AGENTS.md).
For setup and focused test commands, use the [development guide](development.md).

## Runtime map

```text
Next.js task page -> /api/delayed-tasks (uncached HTTP adapter)
                         |
Mikufans / DDTV events -> WebhookService (one running process, one task owner)
  -> MikufansWebhookHandler / LiveSessionManager
  -> MikufansSummaryQueueWorker
  -> enhanced_auto_summary.js
     -> asr/*.js -> python/*.py (ML/ASR workers)
     -> topic_clipper.js / own_stream_clipper.js
        -> clipping/*_selection.js (decisions)
        -> FFmpeg, subtitle/cover output, review registration
     -> ai_comic_generator.py
        -> comic/storyboard.py / comic/prompts.py
        -> comic/screenshots.py -> local FFmpeg and image sheets
        -> comic/image_inputs.py / image_routes.py -> injected provider adapters
        -> provider calls and image output
  -> generated JSON / Markdown / image sidecars and stdout sentinels
  -> MikufansDelayedReplyCoordinator
  -> DelayedReplyService
     -> DelayedReplyPolicy / ReplyContentReader / DelayedReplyArtifactResolver
     -> LiveContentSummaryComposer / DelayedReplyDiagnostics
     -> SupplementaryReplyWorkflow (comic, separate live summary, summary dynamic)
     -> MainReplyPublication / MainReplyCompletion (durable main intent and receipt recovery)
     -> DelayedReplyScheduler / task store
     -> Bilibili API / WeChat Work notifications
```

PM2 runs `dist/app/main.js`. Compiled service edits take effect only after
deploying the emitted files and restarting/reloading that process. Source-executed
JS/Python edits take effect on the next child invocation, so their CLI and module
exports must remain compatible even while the old service is running.

The upload runner is an exception to per-job child loading: its Python
`clip_upload_registry.py worker --loop` process retains imported quality gates
across jobs. After deploying changes to those Python modules, check that no job
is running and restart `clip-upload-queue-runner` before enqueueing affected
clips. Activating a workflow release or restarting the admin API does not refresh
these imports. A queue receipt confirms admission only; inspect the worker
failure and submission receipt when diagnosing a failed upload.

`scripts/clip_upload_progress.py` consumes SDK page/chunk events and writes a
throttled, atomic telemetry sidecar beside the first uploaded media file. It has
no authorization or queue writes. `clip_upload_status.py` joins this observed
progress into `show`/`queue` output without persisting it into registry records.
Media transfer reaching 100% is separate from the successful submission receipt.
`scripts/clip_upload_cancel.py` owns per-ID cancellation under the existing short
queue lock, cooperative SDK transfer abort and the durable final-submit gate.
The worker acknowledges cancellation before releasing an ID for editing; stale
worker snapshots preserve operator requests. Admin cancellation bypasses long
operator jobs through the same fixed registry CLI. See [Web cancellation](web-admin.md#全局投稿进度).

The uploaders pin the SDK's official BDA2 line. This avoids automatic speed tests selecting an
unhealthy alternate CDN. TLS verification stays enabled, and failures still
pass through the existing durable submission-intent reconciliation before retry.
`scripts/clip_upload_pacing.py` wraps actual SDK per-P initialization and owns the
account-scoped SQLite admission/history ledger in `data/runtime/clip_upload_pacing.sqlite3`.
Queue batches and the compatibility upload CLI share five initializations per rolling
300 seconds, including failed attempts. Extra availability probes are disabled.
HTTP 406 sets a separate fixed 600-second account cooldown; `clip_upload_retry.py`
supplies queue retry decisions without changing the independent 137022 policy.
`clip_upload_safety.py` owns pure sustained-406 transitions: three hours of
consecutive observed failures enters 24-hour slow mode (one archive start per
600 seconds), and a further 406 latches a manual pause. The pacing SQLite owner
atomically persists these transitions and a leased WeChat alert outbox; the queue
retry adapter delivers notifications, yields between slow archives, and gates
all work while paused. A successful archive/other terminal failure or an
unobserved gap over 30 minutes breaks the failure episode. Pauses survive restart
and expiry; explicit operator resume releases them into a new 24-hour slow mode.
The existing per-P rolling admission and 137022 cooldown continue independently.
Progress sidecars retain version 1 with additive `lastEvent`/`failureStage` fields.

The Next.js task API forwards to `WEBHOOK_BASE_URL` (default
`http://127.0.0.1:12523`). It must never initialize its own scheduler or modify
production task files. The authoritative endpoints are
`GET /api/delayed-reply/tasks`, `POST /api/delayed-reply`, and
`DELETE /api/delayed-reply/tasks/:taskId`. After deployment, the webhook service
must be updated before using the new task-list/cancellation adapter.

## Ownership

| Area | Owns | Must not own |
| --- | --- | --- |
| `src/app/main.ts` | process/CLI composition | media algorithms, room policy |
| `src/app/api` | web-to-service HTTP adapters | service instances, durable queues |
| `services/admin`, `tools/admin` | loopback operator API, fixed config files with revisions/backups, registered media streams and serialized existing CLI intents | media algorithms, direct clip/upload queue mutation, an additional delayed-reply scheduler, process deployment |
| `src/core`, `src/utils` | configuration, logging, errors, shared infrastructure | application/service/workflow imports |
| `src/services` | long-running state and external adapters | application/UI imports, one-off batches |
| `services/ai/goodnight` | naming policy, reply prompts and validation | provider HTTP or file persistence |
| `services/qqbot`, `tools/qqbot` | authenticated QQ admission, optional all-message group archive, bounded group context and summary reads, fixed private guidance, bounded Agents SDK recording/image/video/chat tools, room-scoped evidence, server-bound media, video draft review and admission through the fixed Seedance QueueStore bridge; see [QQ bot guide](qqbot.md) | Bilibili publication/credentials, arbitrary agent tools or paths, owning a second media scheduler or automatic activation |
| `services/live-vote/reminders` | configured-room daily reminders, quiet-window decisions, durable send intent, admin commands and room/WeChat adapters | independent send queue, recorder connections, medication dosage decisions; composition stays in `runVoteBot` and `MultiRoomVoteBot` |
| `services/live-vote/questions` | bounded configured-room evidence; `QuestionScope` explicit-name routing, `QuestionCorpus` sequential cross-room retrieval, `GiftCatalog` read-only curated gifts; question agent and global admission/cancellation | shell/arbitrary filesystem tools, media processing, publication, independent send queues |
| `services/live-vote/OpeningAudio` | fixed, cancellable FFmpeg adapter for level measurements from a local FLV paired with a discovered subtitle | model-supplied paths or commands, media writes, speaker attribution |
| `questions/QuestionTools`, `QuestionReadTools`, `QueryTiming`, `RecordingMetrics`, `RecordingStats`, `ReadToolEvidence`, `PublicSearchRuntime`, `StockSearch` | shared read-only tools for Web, danmaku, QQ and comments with model-selected parameters, deterministic statistics and model-written replies, one optional progress callback per question for QQ and danmaku, scoped QQ/comment sessions with bounded evidence, per-question public IDs, bounded security resolution/quotes and configured search transport | model credentials from another channel, publication, image jobs, arbitrary URLs/paths |
| `questions/RecordingBrowser`, `RecordingOpenings`, `RecordingCalendar`, `CuratedRecordingSources`, `QuestionTools` | per-question opaque recording IDs, dated listing, bounded batch/range reads, multi-day opening windows and recorded-text presence calendars, recorder-clock copy deduplication, previews and arithmetic over cited time offsets | task-specific agents, arbitrary directory traversal, media/queue writes, inferring speakers or authoritative broadcast starts/absence |
| `questions/StreamerKnowledge` | operator-confirmed broadcaster facts, room-scoped hints shared by the recording agent and QQ | automatic learning from chat, treating audience statements as confirmed facts, claiming current schedules from a habitual cadence |
| `services/live-vote/questions/SubtitleIndex`, `SubtitleLexicalIndex`, `SubtitleCorpus`, `EmbeddingClient`, `LocalEmbedding` | versioned subtitle shards, bounded full-text/semantic recall, fixed embedding adapters; local inference process has fixed executable/script/arguments from trusted config | agent-controlled process execution, chat publication, cross-room retrieval |
| `tools/live-vote/subtitleIndex` | single-writer incremental index maintenance, daily Shanghai schedule and catch-up | vote admission, active workflow activation, public replies |
| `questions/RecordingMedia`, `RecordingMediaIndex`, `tools/live-vote/recordingMediaIndex` | room-scoped media coverage from current files, optional fingerprinted duration snapshots populated only by the maintenance CLI, independent scan limits | writing during queries, indexing paths provided by a model, treating interrupted reads as full totals |
| `questions/RecordingFtsIndex`, `RecordingFtsMaintenance`, `tools/live-vote/recordingIndex` | shared read-only SQLite FTS5 recall, atomic source replacement, independent incremental polling of trusted SRT/XML roots; source hashes verified by `RecordingEvidence` before citation | answer generation, recorder mutation, publication, embedding dependencies, agent-controlled paths |
| `live-vote/question-lab`, `questions/EvidenceQuery`, `tools/live-vote/recordingQuery` | loopback question/evidence UI, read-only CLI retrieval, independent local test admission | Bilibili sending, comment publication, bot authorization changes, index mutation |
| `services/bilibili/question-records` | fixed bot-owned summary-dynamic evidence comments and publication-intent journal | agent tool access, arbitrary targets, existing delayed-task store writes |
| `services/bilibili/comment-replies`, `tools/bilibili/commentReplies` | authenticated notifications, trusted private-message admission, bounded text/preview agent with optional model-selected current-video/public-project tools, fixed APIs/CDN and timeline checks, room FTS/clip evidence, server-bound image upload/publication, durable fair queue, text/image quotas, token/send gates, safe feed diagnostics and persisted pause-alert attempts through the configured WeChat destination | desktop tools, arbitrary URLs/paths, full-video download/ASR, shared media queues, automatic activation or retry of ambiguous publications |
| `comment-replies/CommentVisibility`, `tools/bilibili/inspectComment` | bounded read-only anonymous/account comparison of exact reply IDs through fixed comment-list GETs; upstream selection is documented in `docs/bilibili-api-upstreams.md` | publication, model calls, state/queue writes, automatic retries or interpreting absence as permission to repost |
| `comment-replies/CommentAudience`, `CommentProjects` | fixed signed UID-bound profile/medal catalogue reads; bounded operator-approved public project file excerpts with revisions | inferring badges from names/ownership, arbitrary model-selected paths, private configuration, model tools or publication |
| `comment-replies/CommentFeedback`, `CommentFeedbackStore`, `admin/AdminCommentFeedback` | verified own-video mention feedback extracted in the existing answer call, immutable independent archive and read-only admin listing | scanning ordinary comments, additional classification calls, media queue writes or automatic editing |
| `handlers/mikufans` | resource admission, durable summary execution, reply coordination | publishing policy |
| `bilibili/delayed-reply` | task policy, content, artifacts, diagnostics, timers | parent-service imports |
| `src/scripts` | compatible CLIs and existing media orchestration | new long-running services |
| `src/workflows` | strictly typed, compiled stages called by source CLIs | importing source CLIs or services, runtime transpilers |
| `workflows/itinerary` | evidence-bound cross-room plans, bounded extraction, private receipts and candidate-only recall | publication, queue mutation, attendance or sentence-speaker confirmation |
| `scripts/clipping/*_selection.js` | recall, matching, scoring, boundaries | parent workflows, rendering, uploads |
| `scripts/comic/storyboard.py`, `prompts.py` | script contracts and prompt presentation | provider/config/process IO |
| `scripts/comic/screenshots.py` | local frame acquisition, sheet rendering, shared FFmpeg invocation | provider calls, room configuration |
| `scripts/comic/image_inputs.py`, `image_routes.py` | input ordering/provenance, route attempts/fallback | importing the parent, global configuration or provider clients |
| `src/scripts/python` | ML/ASR model implementations | Node process orchestration |
| `services/live-asr`, `tools/live-asr` | explicit single-room CPU worker lifecycle, bounded active-recording discovery, merge-cache timeline mapping | chat/publication, recorder control, processing other rooms implicitly |
| `handlers/mikufans/AsrCpuFallback`, `scripts/python/asr_cpu_fallback` | CPU admission for the original supported model route and bounded per-job CPU overrides under GPU pressure | changing models, queue persistence, publication, migrating running CUDA weights |
| `scripts/python/asr_device_handoff`, `asr_handoff_*` | opt-in per-job standard Paraformer window checkpoints, device policy, aligned PCM and isolated model workers | central queue ownership, publication, rewriting live-producer caches or moving loaded CUDA weights |
| `scripts`, `tools` | reusable operator commands and platform setup | application startup side effects |
| `docs`, `plans` | maintained guides, contracts, architecture decisions and roadmaps | task diaries, experiment results, deployment snapshots |
| `local-scripts`, `temp`, `tmp` | task-specific scripts, reports, captures and experiments (ignored) | reusable product behavior |
| `data/runtime`, `logs`, `output`, `build`, `dist` | mutable state or generated artifacts | hand-maintained source |

`qqbot/QQRecords` owns atomic question/answer transcripts independently of short-lived
dedupe receipts. `admin/AdminQQRecords` exposes a bounded read-only date/filter listing;
`core/admin/qqRecords` owns the shared schema. The QQ router, transcript writer and admin reader
share the text model names in `core/recordingQuestionModels`. Neither page reads provider credentials
nor initiates model calls or QQ publication. See [QQ bot guide](qqbot.md).

`qqbot/QQImageSchedule` owns pure rolling-ten-minute/ten-start admission and queue ETA simulation.
`QQImageQueueInputs` freezes bounded references before admission without persisting platform IDs or signed URLs.
`qqbot/QQImageJobs` owns a durable waiting queue (20 waiting jobs, separate from running slots) and background image attempts under
the existing account owner lock. Generation has an independent bounded deadline;
only a new authenticated mention from the same user/group authorizes delivery.
Persist attempt intent before provider IO and pickup intent before platform IO;
resume queued jobs after restart, but never replay interrupted generation or ambiguous delivery.
Persist rolling provider starts (including gateway retries) before IO; concurrency or rolling limits delay dispatch, not acceptance. Deployment preserves
this journal and artifacts and waits for both reply and image work to become idle.

`qqbot/QQVideoPolicy/Queue/Tools` own trusted creative admission, named image/voice selection,
with `QQVideoInputPolicy/Inputs` owning authenticated quoted/attached video selection, bounded QQ CDN reads and local MP4 validation;
draft preview and scoped confirmation/pickup. `scripts/seedance_qq_bridge.py` is the only QQ queue
writer and uses the existing QueueStore lock; `seedance_queue_runner.py` remains the scheduler.
`seedance_canvas.py` owns the Canvas adapter, operator-authorized automatic credit confirmation,
atomic per-submit quote accounting and durable paid-run intent. Admin projections aggregate this
accounting per app/user without treating quotes as final charges or refunds.
Draft/cancelled jobs are never scheduled; ambiguous runs are observed by their original submit ID.
`admin/AdminAIVideoQueue` is a read-only bounded projection/media resolver for the same queue;
the Next `#ai-video` page only proxies fixed authenticated GET/HEAD routes. See [Seedance](seedance-queue.md).

`questions/LiveOverview` reads fixed generated overview artifacts under trusted recording
roots, preserving the dated session separately from newer observed recording fragments.
`qqbot/QQKnowledge` exposes it alongside the existing corpus tools; the model chooses
operations through Agents SDK, with no keyword-driven eager retrieval. Generated summaries,
goodnight copy and comic narratives support overviews, never verbatim speaker attribution.

Dependencies point from entrypoints to services to shared infrastructure. Leaf
components must not import their parent. Existing script paths remain facades;
internal helpers are not exported unless their callers need them.
The ASR facade retains its path translation exports; `scripts/asr/python_paths.js`
owns the extracted native/WSL payload path mapping.

`services/webhook/FileMerger` owns merged recording XML. Its embedded browser
preview keeps JavaScript in CDATA so the complete output is well-formed XML.
Comment text and user attributes are decoded once on read and escaped once on
write, including when merging a merged file again. Entry parsing tolerates old
malformed preview markup; relative times still use segment durations plus the
existing gap policy, and the remaining `p` fields retain their values.

`handlers/mikufans/CollectingStreamContinuity` retains the source eligibility
floor of the same unprocessed collecting session across an observed end/resume
within the five-minute reconnect grace. A brief resume with no new recording
must not orphan the already closed tail. Actual event timestamps still govern
stale-event rejection; processed sessions, old tails and new session objects do
not inherit this floor. Finalization remains single-owner and status guarded.

`core/media/CampaignEarlyPolicy` decides closed title-switch batches;
`tools/clipping/campaignEarly` observes configured recording roots and delegates
admission to the existing background queue through `scripts/campaign_early`.
`core/media/RecordingCoverage` binds merged-source offsets and early reservations
to media fingerprints. FileMerger writes this provenance; own selection and its
boundary repairs exclude reserved source spans. This adds no separate media queue
or publication authority. See the campaign contract in post-stream-residual-audit.md.

Clip previews and cutting share `clipping/media_runtime.js` for FFmpeg execution
and packet probing. `clipping/own_review_state.js` persists review artifacts using
an injected Markdown renderer; `own_review_artifacts.js` owns refresh orchestration.
Subtitle rebuilding and approval share `clipping/rendered_revision_evidence.js`
instead of importing each other's entrypoints. Audio configuration policy lives
in `audio_config.js`, and legacy REVIEW parsing lives in `clip_review_parser.py`;
the original entrypoints retain their public exports.
The historical `clipping/media_process.js` and `clipping/rendered_subtitles.js`
paths forward to `media_runtime.js` and `rendered_revision_evidence.js`.
`workflows/clipping/radioDanmaku` owns configured radio scope, source-window XML
projection, 200% comment layout and the pre-overlay 30 fps filter. The shared
subtitle renderer supplies decoded dimensions and applies it before speech
subtitles, including edit/creative timeline projection and CPU fallback. `subtitle_encoding.js`
owns the extracted subtitle sizing policy; `topic_clipper` retains its export.
`clip_upload_cli.py` forwards parser construction to the registry's current
factory so both entrypoints expose the same commands and arguments.
The registry delegates `cut` argument registration to `clip_candidate_queue`;
its local feedback precision baseline mode leaves enqueue/worker duplicate checks intact.

`workflows/clipping/editorialStyle` owns the three editorial modes, teaser/body
repetition rules and subtitle timeline projection. `editorialSelection` chooses
one mode per completed baseline, `editorialRuntime` composes immutable highlight
revisions, and `editorialMedia` accepts a resource-scheduled FFmpeg adapter.
`scripts/clipping/editorial_styles` connects both own and keyword producers to
these stages and the existing creative precision runner before final review.
`editorialEvidence` validates composing assets, OP provenance and projected SRT;
final review and the Python worker bind these inputs and the complete timeline.
The local `tools/clipping/styleRuntime` path remains a compatible facade.
`tools/clipping/richAssets` prepares read-only Web ID evidence for Codex's
富素材精切. `workflows/clipping/richAssets` checks ordinary-source eligibility,
validates the recording range and local subtitle clock for unrendered review
candidates, and summarizes authored shot plans. It has no automatic selection or upload role.
`tools/clipping/rich/` composes the standalone Codex director workflow. It reuses the
read-only handoff, checks a frozen Web mark when present, compiles authored
scenes through the creative preflight, and exports new local drafts only.
`scripts/clipping/rich_media.py` and `rich_verify.py` handle local frame/PCM
operations over JSON stdin/stdout. No mark completion, provider invocation, registry
write or upload is available through this CLI. See [富素材精切 2.0](rich-editing.md).
`tools/clipping/style` supplies the standalone pending-review command. See
[three clip modes](clip-precision-experiment.md#三种切片模式与重点前置).

Viewing black-transition cuts use `workflows/clipping/watchBlackPolicy.ts` for
normalized movie-region validation, bounded scan windows and joint continuous
part selection. `watchBlackRuntime.ts` owns source-bound scan evidence/cache and
accepts the existing `media_runtime.js` FFmpeg adapter; it does not import source
CLIs, infer upload authority or write queues. The activity CLI's `watch-splits`
command is a local evidence preview. See [stream activity clips](stream-activity-clips.md)
for region review, timing/threshold contracts and optional integration.
Movie transitions only refine the existing editorial part plan. Viewing targets
and maxima are finite positive seconds chosen for the work's review needs;
alignment preserves the planned part count and length pattern, including short
or long parts, and obeys that plan's configured maximum rather than a fixed
twenty-five-minute target or thirty-minute cap.

The Next workspace proxies `/api/admin` to the loopback operator service (15127),
using a server-only token; delayed tasks still forward to their webhook owner.
`core/admin` contains serializable contracts. Reminder operator edits append to
the reminder inbox and are applied/acknowledged by the existing bot tick; the bot
remains the sole reminder state writer and preserves send receipts. Private
workspace evidence queries reuse the question-lab gate and bounded corpus with
no send/publication adapters. See [web-admin.md](web-admin.md) for configuration
revisions, media roots, command authorization and startup/validation contracts.

`AdminPrecisionMarks` owns the local marks, delivery records and explicit original-to-edit links.
`AdminPrecisionLinks` projects those links and exact delivered media matches onto the original clip
summary from the current registry snapshot. Only the edit's own upload receipt supplies its BV.
The projection never changes the original review revision or writes to the publication registry.
`AdminPrecisionDelivery` binds the selected local master to its source ID, export checksums and public copy.
On explicit approval `AdminPrecisionPublish` runs one serialized admin job. It resolves or registers
the separate master through `registerEdit`, then uses the regular review session and peer gate for that ID.
Previewing an original or an edit has no publication effect.

Viewing public aliases are pure policy in `workflows/clipping/watchPublicNames`;
the presentation facade binds each alias to the evidenced internal identity and
uses it consistently across public copy, Ps and covers. Python upload review
rechecks those bindings and host/column-only tags. Collection title edits use the
full section query when the episode is absent from the four-item season preview.

Optional title alternatives use `core/admin/titles` for shared contracts,
`AdminTitlePolicy` for evidence-bound prompts/validation, and `AdminTitles` for
admin-only drafts and selection history. Generation never changes the current
default. Existing CLI-backed review commands apply explicit selections; durable
job `titleChoice` snapshots measure submitted intent separately from selection
and task outcome. No direct clip metadata/queue writes or automatic default
strategy promotion are allowed. See the title statistics contract in `web-admin.md`.

Cover editing uses `core/admin/cover` for normalized video-relative selections,
`services/admin/AdminCoverPreview` for disposable previews, and the registry's
`cover` command (`scripts/clip_cover_editor.py`) for locked artifact changes.
`cover_selection.py` validates time/crop, extracts and crops the frame before the
existing cover generator adds text. `coverSelection` binds the saved choice to a
part and media identity; ordinary review/copy repair reuses it only on that same
video. Saves invalidate prior approval and never enqueue publication. Preview and
save share the actual renderer, and Web adapters accept registered IDs only.

`audio_archive_pruning.js` owns archive video traversal and protects exact source
recordings named in clip replay receipts; naming predicates are injected by the
compatible `audio_processor.js` facade. `clip_media_retention.py` owns uploaded
clip expiry and durable replay recipes, while `clip_media_restore.py` invokes the
existing media renderers without mutating publication state. The standalone
Windows maintenance task is described in [clip media retention](clip-media-retention.md).
`media_workspace_policy.py` owns pure expiry/path rules for explicitly declared
media caches. `media_workspace_retention.py` owns the operator CLI and filesystem
adapter under the recording root's `_workspaces`; it reuses the upload short lock
and read-only reference protection, never writes publication state. Active or
undeclared workspaces do not expire. See the same retention guide for lifecycle,
legacy path aliases and the separate hourly Windows task.

### Main comment publication recovery

`delayed-reply/MainReplyPublication` persists `mainReplyIntent` before invoking the
publisher: the original request, epoch-millisecond `startedAt`, and whether the
main comment attached the live summary. `MainReplyCompletion` records the normal
or recovered receipt and then resumes existing follow-up work. The scheduler and
task store remain owned by `DelayedReplyService`.

The Python sender adds `publication_outcome` on errors: `not_sent` before the send
call, `rejected` for an explicit API rejection, otherwise `unknown`. The Node
adapter preserves that classification; malformed/missing receipts after launch
are unknown. A refreshed-credential persistence error cannot discard a valid
publication receipt. Only explicit not-sent/rejected failures use normal POST
retry. Unknown outcomes retain the intent and schedule read-only reconciliation
at the existing retry interval (at least one minute), without consuming POST
retries or generating new text. Restarted publishing tasks follow the same path.

`CommentPublicationRecovery` invokes the fixed `bilibili_comment_receipt.py` CLI.
It reads up to three time-ordered comment pages from the original resource and
accepts exactly one top-level match for current account UID, original normalized
text, image presence and attempt time (-5 seconds through +120 seconds). Each
lookup is bounded to 30 seconds. Absence, moderation invisibility, ambiguous
matches, account changes, slow publication outside that window or unavailable
reads never authorize another POST; reconciliation continues until ordinary task
expiry. Legacy tasks without an intent or lookup adapter remain unknown/failed.
This recovery applies to delayed main replies, not the separate comment-chat or
supplementary publication workflows. It adds no content-review stage.

### Extracted orchestration components

- `scripts/clipping/creative_requests.js` owns request construction, response logs
  and existing draft reuse; `creative_evidence.js` owns resource-scheduled frame
  capture/contact sheets; `creative_story_stage.js` owns story selection and its
  existing repair flow. `creative_runner.js` composes them and retains its export.
- `scripts/background_clip_support.js` owns queue admission and reusable clip
  operations. `background_clip_runner.js` owns execution/progress and remains the
  child CLI target. Summary and campaign adapters import the support module,
  avoiding a dependency cycle through the worker entrypoint.
- `scripts/background_clip_lanes.ts` coordinates a foreground recording and an
  isolated archive worker under the queue owner's lock. Only the parent mutates
  queue entries. A durable continuation retains the job ID and stage receipts.
- `scripts/clipping/ownDelivery.ts` serializes per-recording registry commits and
  preserves submission receipts. `own_delivery.js` binds those decisions to files,
  review and registry adapters. `clipTelemetry.ts` emits per-job activity snapshots
  for the read-only admin service. Telemetry is never publication authority.

- `scripts/clip_upload_policy.py` owns rolling-window event normalization,
  deduplication and quota calculation without filesystem/network access. The
  registry retains compatibility functions and supplies its current limit/window
  settings. `clip_upload_state.UploadStateIO` narrows snapshot/status-commit
  dependencies to locks and persistence; it has no publication capability.
- The registry's `save_json` replaces complete snapshots atomically. Windows
  sharing failures retry the replacement at most five times, then preserve the
  previous file and report the failure; they never fall back to truncating live
  registry/queue JSON while readers are active.
- `scripts/clip_upload_cancel.py` also owns editorial exclusion. Unqueued IDs use
  the short queue transaction without stopping an unrelated upload worker; active
  IDs retain the existing worker-lock/cancellation boundary. The registry retains
  its CLI and compatibility export.
- `services/admin/AdminAsrHistoryObserver` owns incremental history observation;
  status/page adapters do not own its loop. See the history contract in web-admin.md.

## Language decision

Keep TypeScript and Python. They serve different runtime/ecosystem needs.

- TypeScript is the default for new Node functionality, HTTP handlers, schedulers,
  queues, shared rules, and long-running services. The control-plane directories
  are TS-only.
- Existing source-executed JS remains supported. Structural extraction of existing
  JS can preserve JS to keep current deployments operational. New logic should be
  TS; migrate a CLI only once its complete compiled release and compatibility
  entrypoint can be tested together. Do not make live JS depend on a dev-only
  transpiler or a partially built `dist`.
- Python remains for ASR, speaker processing, model runtimes, and Python-native
  Bilibili/media tooling. A wholesale rewrite adds risk without reducing the
  number of runtime responsibilities.
- Across processes, use explicit arguments, environment fields, JSON sidecars,
  and documented sentinels. Preserve names, units, required fields, and error
  behavior in contract tests. Incidental log text is not an API.

The service build excludes Next.js routes and TSX. It keeps `allowJs: false`
and `noEmitOnError: true`. The application type check still includes legacy
JS imports during the migration. The unused `tsc-config.json` snapshot and the
obsolete configuration-overwriting migration generator have been removed.

### Compiled workflow releases

`npm run build:workflows` strictly compiles migrated stages to an immutable,
content-addressed directory under `build/workflow-releases`. It writes a candidate
descriptor at `build/workflow-candidate.json` and does not activate that candidate.
Jest and the Node release tests use the candidate; ordinary verification does not
change the active workflow release or production `dist`.

After validation, `npm run workflow:activate` atomically updates
`data/runtime/workflow-release.json`. Source CLIs load all migrated stages from
this one release. `DANMAKU_WORKFLOW_RELEASE` explicitly selects a release directory
for isolated runs. The bridge verifies the manifest and every file digest before
loading modules. It does not import TypeScript or ts-node. Keep prior release
directories for rollback; restore the previous pointer to roll back activation.

To deploy isolated leaf stages from a shared workspace, repeat
`--overlay-entry <entry>` with `npm run build:workflows --`. The candidate retains
every other active entry and file byte, checks the active manifest digests, and
replaces only the selected JavaScript/declaration pairs. Entries requiring local
or dynamic dependencies are rejected; use a complete release for those changes.
Inspect and validate the overlay candidate, then repeat the same command with
`--activate`. Activation refuses a changed active pointer during the build.

When a source-executed CLI adds a `loadWorkflow` entry, register that entry in
`src/tools/workflows/workflowEntries.ts` and its isolated test fixture. Validate and activate the complete
release before running the updated CLI in production; an older active manifest
cannot load the newly added entry. Use an explicit release directory for isolated
validation rather than assuming the latest candidate is active.

`buildSubtitleEvidence().sourceSha256` retains its v1 source serialization when
public speaker policy changes. Its historical row label is a digest input only;
cue speakers and public copy still require independently verified identity. A
policy update must not masquerade as a changed recording or invalidate unchanged
source/subtitle revisions.

Both `node src/scripts/ai_text_generator.js --check-runtime` and
`node src/scripts/enhanced_auto_summary.js --check-runtime` validate/load the
compiled stages without contacting providers, reading production queues, or
starting a scheduler. The larger JS orchestration is still being migrated in
stages; these compatibility entrypoints remain the supported CLI paths.

### Automatic clip media and usage

The source adapters in `scripts/clipping/astraReview.ts` select eligible song
packets and automatic final reviews. `astraEvidence.ts` binds local excerpts
and decodes bounded media through the normal FFmpeg admission path.
`astraVideo.ts` validates client-side read requests against one clip.
`astraRequests.ts` pins the project route per review and meters each Responses
exchange. The main selection and publication workflows retain editorial and
release authority. Missing usage persistence disables new native requests.

`workflows/ai/usage.ts` owns per-run receipts and summaries.
`usagePricing.ts` records versioned USD estimates separately from enforced
CNY reservations. The background worker forwards numeric run summaries into
a payload sidecar for the read-only admin adapter. Prompt and media bytes
stay outside these ledgers. See [clip publication](clip-publication-policy.md)
and [activity policy](stream-activity-clips.md) for scope and rollback.

### Configuration and history

Text tier policy lives in `workflows/text/profiles`: `ai.text.profiles.flash/pro`
hold bounded credential-free routes, and `defaultProfile` opts ordinary daiYu
calls into flash. Existing text and media adapters own HTTP and usage recording.
Explicitly pinned strict stages retain single-model behavior. Topic preflight
and game/activity verifiers opt into pro; their cache signatures bind resolved
routes and their evidence validation remains independent of provider fallback.
See [text tier runtime settings](runtime-notes.md#text-model-profiles).

`core/config/config-contract.json` defines the Node/Python contract. The readers
select one main JSON file: explicit `CONFIG_PATH`, then `production.json` when
`NODE_ENV` is `production` or `automation`, then `default.json`. An explicit missing
file is an error. An absent `NODE_ENV` selects development. Production does not
inherit keys removed from its config. This preserves the existing Node behavior
and aligns Python with it. UTF-8 BOMs are accepted; arrays/null replace values and
objects merge when applying secrets. Environment overrides follow secrets.

`ConfigLayers.ts` is used by the service and compiled source-CLI bridge;
`config_contract.py` interprets the same contract for Python. Runtime schemas and
defaults remain in their respective consumers. Cross-language tests compare the
entire merged JSON before those schemas. Relative config paths resolve against the
repository, independent of cwd. `DANMAKU_PROJECT_ROOT` can explicitly select a root.

Both reply stores now resolve `data` from the repository. `ReplyHistoryStore`
imports the historical sibling `../data/reply_history.json`, merges by dynamic ID
(successful records win over failed records), restores dates and preserves the
source file. Backups live in `data/runtime/reply-history-migration`; a digest marker
prevents unchanged records from being reimported after cleanup. Changed legacy
files after a rollback are merged on the next start. Invalid history fails startup
instead of silently creating an empty store.

### PM2 deployment

After `npm run verify:all`, stage service output with
`node node_modules/typescript/bin/tsc -p tsconfig.build.json --outDir dist.next-structure --incremental false`.
Activate the tested workflows with `npm run workflow:activate`, then run
`./tools/deploy-webhook.ps1` from PowerShell. It verifies staged JS/JSON against
`build/service`, checks both CLI releases, refuses processing/imminently due tasks,
snapshots state, preserves future delayed-task identities and deadlines,
restarts only `danmaku-webhook`, migrates history while the old process is stopped,
and verifies health and historical identities. Failure restores the prior `dist`.
This single fork-mode PM2 process has a brief restart window. The script is scoped
to this repository's service on port 12523 and does not deploy other PM2 apps.
The independently deployed `dist/comment-replies` and `dist/qqbot` partitions are
copied unchanged into the verified service candidate before switching directories.
Their file hashes are checked against the running runtime; conflicts with emitted
service output, links or concurrent changes abort the deployment. Their processes
and credentials remain under their own deployment owners.

## Verification

| Command | Purpose |
| --- | --- |
| `npm run verify:quick` | strict application types, service types, lint, architecture |
| `npm run verify:core` | quick checks, candidate workflow build, Jest |
| `npm run test:node` | portable Node test-runner cases |
| `npm run test:python` | portable Python suite under `tests` |
| `npm run test:integration` | service-owned HTTP and generated-file/reply workflow |
| `npm run test:compiled` | isolated build plus the same workflow against emitted JS |
| `npm run verify:all` | all portable checks above |
| `npm run test:python:asr` | additional ASR resource/device tests, requires ML dependencies |
| `npm run build:isolated` | candidate service output in `build/service` |

`verify:all` never cleans or emits to production `dist`. There is no implicit
`prebuild` cleanup. `npm run build` still targets `dist` for deployment compatibility;
only use it when updating that runtime is intended. `clean` is explicitly destructive.

Do not indiscriminately execute `src/scripts/test_*`: several historical
diagnostics call paid providers or publish comments. Portable test discovery is
deliberately narrower. Changes to business behavior need focused tests at the
owner; publication changes also need persistence/idempotency workflow coverage.

## Automated constraints

QQ media operator privileges are resolved from configured authenticated user digests by `QQMediaAccess`,
never from nicknames or model choices. Image reservations stay in `QQWorker`/`QQImageJobs`; video
frequency and active-task reservations are committed under the existing QueueStore lock by
`seedance_qq_bridge` using pure `seedance_qq_limits` decisions. Draft timestamps and admitted
timestamps are distinct; quota checks must cover both direct admission and draft approval.

`npm run architecture:check` scans TS, TSX, JS, and Python source/workflow files:

- New production/workflow files have a 1,200 physical-line budget. Existing
  oversized files have per-file frozen budgets in the checker; lower them after
  extraction rather than adding headroom.
- Static TS/JS dependencies are parsed with the TypeScript compiler API. The
  checker rejects dependency cycles and ownership reversals, including web
  adapters importing service instances and decisions importing parent workflows.
- Python files are parsed with Python's AST without importing/executing them.
  Comic contracts/prompts cannot import provider/configuration/process modules.
- TypeScript-only control-plane directories, root-file placement, the service
  build boundary, and absence of implicit prebuild actions are enforced.
- Mikufans recording lifecycle code delegates process/queue work to its worker;
  delayed-reply timers stay in `DelayedReplyScheduler`.

The graph includes literal `createRequire` aliases anchored at the caller or the
repository package.json, plus `loadWorkflow` bridges resolved through the same
entry catalogue used by the release builder. `--json` reports `bridgeEdges` and
`unresolvedImports` (file, line, expression) alongside violations. Computed targets
and unrecognized anchors remain an explicit inventory, not a new execution gate.
This is still a static TS/JS graph, not proof about arbitrary loader aliases,
lexical shadowing or Python runtime imports.

## Change guide

Cross-room plan memory belongs to `workflows/itinerary`; source adapters attach it to
ASR discovery and goodnight/image contexts. See [streamer itinerary memory](streamer-itinerary-memory.md)
for rollout, time/citation contracts, token budgets and read-only accounting commands.

Public stream events belong to `workflows/memory`. The post-stream context adapter
invokes extraction. `QuestionCorpus.overview` reads the scoped projection for all
recording tools. See [streamer memory](streamer-itinerary-memory.md#直播长期记忆).

| Symptom/change | Start here |
| --- | --- |
| recording order, reconnect, segment finalization | `MikufansWebhookHandler`, `LiveSessionManager` |
| durable queue, GPU admission, child-process progress | `MikufansSummaryQueueWorker`, `MikufansAsrResourceController` |
| room names or generated goodnight wording | `GoodnightReplyPolicy` |
| @鹿饼 recording questions, agent tools, query limits | `live-vote/questions`; runtime/send composition stays in `runVoteBot` and `MultiRoomVoteBot` |
| B站评论/@鹿饼Shikamochi 自动聊天、安全、额度与公平排队 | `bilibili/comment-replies`; explicit CLI composition in `tools/bilibili/commentReplies`; [comment reply contract](bilibili-comment-replies.md) |
| 岁己 daily reminders, quiet windows, reminder commands | `live-vote/reminders`; share the bot send queue and persist intent before sending; contracts in `docs/live-vote.md` |
| missing output path or delayed registration | `MikufansDelayedReplyCoordinator`, `DelayedReplyArtifactResolver` |
| expiry, duplicate identity, retry classification | `DelayedReplyPolicy` |
| front matter, body cleaning, publishability | `ReplyContentReader` |
| primary publication and lost receipts | `delayed-reply/MainReplyPublication`, `MainReplyCompletion`, `CommentPublicationRecovery` |
| task locks, scheduling, cancellation | `DelayedReplyService` |
| supplementary publications, durable intent and independent retries | `SupplementaryReplyWorkflow` |
| summary/comment length or generation diagnostics | `LiveContentSummaryComposer`, `DelayedReplyDiagnostics` |
| keyword window, candidate recall, subtitle boundaries | `clipping/topic_selection.js`, `clipping/own_selection.js` |
| explicit same-recording numeric keyword precision bundles | `workflows/clipping/precisionBundle`; registry facade in `precision_publish.py` |
| source-bound keyword bundle publication and absorbed member IDs | `scripts/precision_bundle_review.py`; rechecked by `clip_qa.py` and ordinary source-window duplicate policy |
| cross-room collab evidence, reviewed clock mapping, peer insets and solo audio | `workflows/clipping/collabPolicy`, `collabSync`, `collabRuntime`; local adapter in `tools/clipping/collab`; [collab contract](cross-room-collab-clips.md) |
| storyboard JSON or comic prompt presentation | `comic/storyboard.py`, `comic/prompts.py` |
| requested screenshots, source-video resolution, local FFmpeg capture | `comic/screenshots.py` |
| Bilibili video and subtitle download for creative references | `scripts/bilibili_download.py`, with QQ source binding in `services/qqbot/QQBilibiliPolicy` and `QQBilibiliInputs` |

Continue decomposing large orchestrators at the ownership boundaries above;
line budgets are maintained in the architecture checker. The history migration
contract is described under Configuration and history. Do not move existing
persistent stores as a cosmetic cleanup; untrack ignored logs without relocating
the paths used by running processes.
