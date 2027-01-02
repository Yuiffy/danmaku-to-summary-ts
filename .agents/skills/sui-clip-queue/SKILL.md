---
name: sui-clip-queue
description: Manage Sui livestream selection, queued clipping, subtitle correction/burning, AI precision editing and reviewed Bilibili publication. Use for 小岁/老岁 clips, livestream topic search, 精剪/精切 feedback, Web 待精切清单 or 富素材精切 by Codex from an ordinary clip ID, or improvements to post-stream automatic selection.
---

# 岁己选材切片队列

Use this skill for the whole path from a selected timestamp to a reviewable, upload-ready artifact. Keep selection evidence, media processing, and upload authorization separate: discovering a topic does not authorize uploading it.

## Repository and storage

- Work in `D:\workspace\myrepo\danmaku-to-summary-ts`.
- Keep queue state in the ignored `data/runtime/manual_clip_queue.json`.
- Check disk space before rendering. After each verified export, archive the deliverables and clean up unused large intermediates **before close**, following the checks in `docs/clip-media-retention.md`. Recheck on confirmed publication. Report space reclaimed and any large leftovers. Apply this per clip even in batches.
- Keep scripts and small research evidence in ignored project task directories. Put large temporary media in the recording root's `_workspaces/<task>/scratch/`, created by `python src/scripts/media_workspace_retention.py new --name <task>`; never in repository `temp/` or `tmp/`. Archive final outputs and editorial evidence first, then run `close --name <task>` to start the minimum seven-day cache retention period. Existing production recording-local temp paths remain compatible. See `docs/clip-media-retention.md`.
- Keep final manual clips beside the recording in `manual_requested_clips` unless the user explicitly gives another output directory.
- Read `docs/old-sui-clip-search-playbook.md`, `docs/manual-clip-queue.md`, and `docs/post-stream-residual-audit.md` when the task involves old recordings or automatic selection.
- Recording search roots are split by lifecycle: search the active D-drive root first, then the E-drive archive for older or already-moved recordings. The archive is a source location only; manual clip outputs remain mapped to D for easy cleanup.

## Workflow

### 岁己的三百六十五里路

剪游戏长途跑图、跑尸系列时，先看[三百六十五里路剪辑指南](references/long-game-runs.md)。先找到成功抵达的画面，再向前核对每一趟完整路线。

### Complete song cuts and synchronous viewing

For complete per-stream 歌切 or 同步视听, read `docs/stream-activity-clips.md` and
use `npm run activity:clips -- run` with the recording/SRT/XML. This dedicated
workflow preserves full performances and continuous viewing Ps, the original
audio mix, a per-stream `SONGS.json`, and one multipart submission per kind.
The daily default reuses `LIVE_CONTENT.json.activityTimeline` from the existing
summary request and calibrates short boundary audio/energy data in bounded batches.
Do not repeat a full-stream scan or whole-recording ASR for each normal stream;
`--scan` is an explicit diagnostic workflow, never an automatic fallback.
Use the dedicated `【岁己歌切】` / `【岁己同步视听】` title prefixes and local
music/cinema cover templates, separate from ordinary `【小岁】` highlights.
Song covers prominently display actual song names and the recording date; never
use a large generic `歌切` label. Song collection episode titles omit
`【岁己歌切】`, while the archive title retains it. Preserve existing online
human title edits when updating an already published cover.
Viewing public titles use recognizable funny aliases before the recording date,
never the original film/franchise name or abbreviation. Use the same alias in P
titles, descriptions, cover text and collection episodes; viewing tags are only
岁己、小岁、同步视听、虚拟主播. Keep the actual evidenced name internally and
bind it to `presentation.publicNames`; unknown identities/aliases remain drafts.
New summary/scan requests supply `publicName` without a separate naming request.
Covers
use the full original viewing screenshot with a small alias/date overlay, never
a large generic `同步视听` headline. An unresolved film name remains a draft
and cannot pass publication review. Reuse the existing overview and the session's
source citations to recover a missing name; do not add a separate AI naming pass.
For pending bundles, `activity:clips restyle --manifest <UPLOAD_MANIFEST.json>`
updates presentation under the same IDs without AI, ASR or video re-encoding.
Inspect original audio/frame verification and unknown title/boundary warnings.
Use its `approve --metadata ... --note ... [--enqueue]` command after review.
Configured `streamActivityClips.automaticPublication` may approve only new, current,
independently verified complete summary-mode packages through its bound final AI
review and existing upload worker. Keep automatic authority distinct from human
review. Report statuses in the existing list only, without individual BV/success
messages. Known source-timing repair and pending-ID revisions use the maintained
`--repair-timing --transcript-record ... --revision-note ...` flow documented there;
never approve the original mismatched videos or alter queue JSON.
Keep the dedicated collections separate from ordinary topic/highlight routing;
do not enqueue each song or viewing P as a standalone short clip.

### Precision editing and feedback

When the user asks to edit the Web **待精切** list, follow the
[batch handoff](references/rich-asset-editing.md#处理-web-待精切清单).
Read all marks with `npm run --silent clips:marked`. Do not ask the user to
transcribe IDs. Marking a clip alone never schedules work or approves publication.

**富素材精切** is the user's name for a Codex-directed recut. When the user
names it, refers to the 七个抖音 example, or picks an ordinary Web clip or 待核对 candidate ID for
Codex to re-edit, read [富素材精切](references/rich-asset-editing.md) first.
Default to the [2.0 local packet and director workflow](../../../docs/rich-editing.md).
Use the compact text first. For authorized parallel work, start fresh contexts
with one scoped packet per director. Always preserve individual manual listening,
visual checks, the original revision and the final preview handoff.
The local `clips:style --mode 富素材精切 --id` helper only gathers evidence.
Continue with the scene design, missing assets, edit, listening and preview
yourself. Keep automatic jobs, existing IDs and published videos unchanged.
For explicit automated precision retries or subtitle-only corrections use
their dedicated paths below.

For cross-room collab highlights (one primary POV with peer face/chat insets and
independent muted-call cutaways), read `docs/cross-room-collab-clips.md` and use
`npm run clips:collab -- --help`. Build reviewed per-segment clock mappings and a
room-scoped evidence dossier before selecting shots. Keep one audio source per
shot; never infer speakers from the transcript's room or overlay unsynchronized
peer media. The command produces a separate pending-review revision, without
queue/publication authority. Multi-source revisions must not masquerade as a
single-source numeric candidate rebuild.

Use the three editorial modes documented in
`docs/clip-precision-experiment.md#三种切片模式与重点前置`: 普通 preserves the existing
baseline, 重点前置 uses 2–20 seconds of strongest complete lines followed by the
hash-bound 鹿饼 OP and the body, and 精切 uses the existing numeric precision flow.
Both automatic own-stream and keyword production use their `editorialStyles`
setting: auto chooses among all three based on the complete baseline subtitles;
ordinary/highlight_first/precision fixes one mode. The workspace config editor
offers these choices.
Both production and development pin `editorialStyles.enabled: true`,
`mode: ordinary` and `requirePrecision: false`. Keep this selector enabled so
the legacy creative experiment cannot take over. New ordinary clips go to Web
for review. Wait for the user to choose an ID before making a separate local
Codex recut. Use [富素材精切](references/rich-asset-editing.md) for that handoff.
Preserve deferred candidates, source playback, original files and numeric IDs.
Publication needs its own authorization.
`opManifests` is a nonempty unique pool sampled equally once per front-loaded
revision. Production uses the separate “鹿饼伤心了／鹿饼根本就没心” and
“鹿饼的切片你都要看” manifests. The selected concrete asset stays hash-bound
through review/upload; keep old OP files immutable. Legacy `opManifest` remains
the fallback when no pool is configured; local `--op` explicitly fixes a version.
This setting supersedes legacy experiment sampling while
enabled. Failed selection/rendering retains an honestly labelled ordinary clip.
Final review still checks the current media, OP provenance/seams and keyword or
actor evidence; no style grants publication authority. Each new recording job
refreshes configuration once. Restart the idle background clip worker after
activating a code release because it pins that release for its process lifetime.
Run `npm run clips:style -- --help` for the separate local entry. Draft highlights
from the rendered baseline timeline, review original audio/context, then render
a separate pending-review revision. A contiguous opening normally moves ahead of
the OP without repetition; a montage from later positions keeps the complete
body to explain it. This command never approves, registers or uploads the revision.

For the “快乐小岁” episodic game highlight series, read
[happy-sui-series](../happy-sui-series/SKILL.md). It covers dense multi-stream
selection, chronological story bridges, speech tails, teasers and continuation points.

For complete game archives and future automatic game submissions, read
`docs/stream-game-clips.md` and use `npm run game:clips -- run`. Preserve the full
allowlisted gameplay, perform full text and visual coverage checks, verify original
boundary audio and every public chapter, and query the account's current multi-P
permission. Keep long complete sessions in a few submissions with chapter timelines
when multi-P is unavailable. Follow explicit user preferences for external subtitles;
do not burn them merely because ordinary highlight clips use burned subtitles.
Upload authorization comes from the user/configured allowlist, not detection.
Subtitle or collection retry never authorizes resubmitting an already successful BV.

For 精剪/精切, read [references/precision-editing.md](references/precision-editing.md) for how AI chooses
content, cuts, visual emphasis, placement, audio and final review. The shared automated pipeline uses
these same rules; a one-clip experiment must not become a hardcoded rule for unrelated material.
For game-object stories where a visible item is noticed, approached, collected and then missed,
also read [references/game-object-story-clips.md](references/game-object-story-clips.md). It defines
the evidence chain, OpenCV candidate recall limits, complete action/speech boundaries and the
full-radio-danmaku review checklist.

For a user-selected same-recording multi-topic keyword bundle, use the numeric
`precision-bundle --ids ... --title ... --description ... --cover-text ... --note ...`
registry command described in `docs/clip-precision-experiment.md`. It creates one
separate pending-review precision artifact, preserves member IDs and records the
original-to-bundle timeline; it never enqueues or uploads.
With explicit publication authorization, use `approve-bundle --revision ... --review-note ...`
to validate/register one submission and absorb its original members, then enqueue the returned ID.
The command records user authorization without claiming human audio/visual review.

### Numeric candidate corrections

For a finished, unregistered multi-room straight cut or verified local EDL export, use
`npm run clips:register -- --input <export-directory-or-pending-local-JSON> --apply` for Web review.
Omit `--apply` to check only. Do not hand-copy hashes, clocks or burned subtitle fields.
See [single-source minimum fields](../../../docs/clip-precision-experiment.md#已完成精切的-web-登记)
or [multi-room exports](../../../docs/cross-room-collab-clips.md#web-待审成片). This never authorizes publication.

The admin “按意见修改并投稿” action applies feedback and publishes directly.
Use the existing numeric `rebuild`, `cut`, or `approve-review` command with
`--feedback-authorized`; AI findings remain advisory. Preserve explicit user
titles and corrections. This records feedback acceptance, never a claim of
audio/visual review. Missing files, failed renders/audits, source changes and
duplicate publication of the same ID still require actual execution repair.

When recovering a failed Web feedback job, first read its saved `edits` and
`titleChoice` and the current saved title selection. Apply that exact title
through the existing review command before enqueueing; the original metadata
does not supersede a failed job's user intent. A title-only change on complete
media uses `approve-review --title ... --feedback-authorized`, without rebuilding
the video. CLI enqueue and worker title guards must pass; never clear a saved
selection just to unblock recovery unless the user explicitly withdraws it.

Own-stream rendered clips, including held/failed clips and rejected candidates,
also reserve numeric IDs. Their single review sorted by numeric upload ID lists the blocking
issues beside each ID. Read `docs/topic-event-editorial.md#own-stream-review-ids`
for `clips:review`, rendered `subtitles`, and explicit `approve-review` commands.
Registering or refreshing IDs never approves or uploads a clip. `correct` now
routes own-stream clips to a separate versioned rebuild path; it never edits an
already burned video in place or treats a changed SRT as a changed video.

For an own-stream rendered clip, `correct --id ... --from ... --to ...` preserves
the original media/SRT and prepares a revision under the same ID. `cut --ids ...
--review-note ...` renders that revision from the source recording without uploading.
`correct --enqueue` or a later `enqueue` snapshots the revision for the existing
worker to rebuild, audit and upload. Unconfirmed attribution/public copy first
requires `rebuild --id ... --review-note ... --source-kind ...` with reviewed copy.
For rejected overlong own-stream candidates, `rebuild` also accepts a per-clip
`--allow-long --duration-note ...`; optional `--start` and `--end` are absolute
recording seconds and must be chosen before correcting words. Length alone is not
an editorial rejection: retain a coherent longer topic when its setup, development
and ending justify it. Never use a duration note to bypass another rejection.
Published IDs may be revised/rebuilt locally but cannot be enqueued again, even
with `--force`; replacing the existing submission is a separate operation.

For a failed creative precision attempt that retained its ordinary own-stream
video, use `python src/scripts/clip_upload_registry.py precision --id ... --note ...`.
It verifies the source and reviewed baseline, then renders a separate local
revision under `precision_revisions/<ID>/`. Read the returned `RESULT.json` and
QA evidence; a fallback is a failed attempt, not a completed precision clip.
This command does not upload, replace published media, or send notifications.
See `docs/clip-precision-experiment.md` for its contract.
Two optional switches change the cut itself. `--speed-plan <json>` speeds up
no-information stretches (walking, re-fighting, waiting) at 1.2–10x; windows are
absolute recording seconds, bound to the clip ID, snapped to subtitle boundaries,
and rejected when they cover setup/payoff/reaction/closing content or when less
than half of a window survives the edit. Below 2.5x a sped cue must still clear
0.75s of reading time; at 2.5x and above the original captions for that span are
dropped and the render stamps a "rate × fast-forward, duration" badge in the top
right corner, so the jump reads as an edit rather than as stutter. `--no-bgm`
keeps the operator's own audio bed
without adding post BGM, for recordings that already carry music. A clip created
through the manual queue has no own-stream selection plan, so it also requires
`--local-clip-note` stating why that segment was requested.
Use `--style compact` when the user wants tight story editing, face/key-object
closeups, denser effects and background music. It keeps approved subtitle words,
maps complete retained cue groups to the shortened timeline, and separately
reviews story continuity, visual focus and actual audio levels. A local retry may
use `--resume-from <revision-directory>` to reuse matching story/moment drafts;
an unchanged timeline and moment list may also reuse the visual draft. Source
and baseline identities are checked again; validation, rendering and final QA rerun.
When gameplay/routes are important, use `--avatar-mode circle` to keep the main
scene visible and enlarge the face in a round inset. Review its three-frame
placement against the character, route, HUD and subtitles. Default
`creative.focusPlacement: source` keeps the enlargement at the original subject
and groups reaction stickers nearby; subtitles move/reflow around it without
shrinking the standard font or changing SRT words. Do not relocate an avatar over
chat merely because a free corner looks convenient. `focusInset` also supports
in-place text/chat or object emphasis, using actual frame dimensions.
For edge avatars, the configured larger face inset may extend beyond the canvas;
keep all source padding outside the visible screen and preserve eyes, mouth and
chin. Do not shrink/reposition a full circle merely to fit its border. During a
full-frame detail zoom, use `faceInset.mode: retain` when the face is cropped out:
sample the original source separately at 1:1 size so the main detail remains dominant.

New compact plans must choose an `editorialProfile` from the content: gameplay,
conversation, story, tutorial, performance or mixed, with matching tone and
density. Preserve tutorial steps and continuous performance; neutral/serious
material must not inherit canned laughter or playful BGM. Do not use a fixed
compression ratio to reject a coherent new plan. Reuse a reviewed legacy comic
profile only for the same bound source and timeline.

The configured `creative.laughAssets` pool rotates distinct approved excerpts,
prioritizing unused material and avoiding adjacent repeats. Check actual source
hash plus excerpt boundaries, not just different asset names. Store the chosen
asset and excerpt in the result and keep source attribution with the catalog.

For an existing numeric candidate ID, use the upload registry directly; do not
create another manual task or run ASR/FFmpeg yourself. Candidate SRTs exist before
the pending stage (older candidates are prepared lazily):

```powershell
python src/scripts/clip_upload_registry.py subtitles --id 123
python src/scripts/clip_upload_registry.py correct --id 123 --from "zzz" --to "睡睡睡" --enqueue --note "用户确认改词并要求投稿"
```

Use the actual ID and exact user-confirmed words. Omit `--enqueue` unless the user
requested upload. `--cue 7` limits a correction to one local subtitle cue; otherwise
all literal matches in that candidate are replaced. The same word in its public
copy is synchronized. A missing match fails without enqueueing. Do not edit the
original recording SRT, approval hashes or queue JSON. The command returns after
queueing; the existing upload worker burns subtitles, makes the cover, audits and
uploads using the same ID. Confirm the worker is online and report queued; do not
wait or poll repeatedly. See `docs/topic-event-editorial.md` for the full recipe.

### Automatic subtitle preparation

New Sui ASR outputs use the room-scoped `asr.subtitleProofreading` stage before
writing SRT. Read `docs/asr-backends.md#自动字幕预校对` for its contract. It applies
curated, context-bound aliases and only uses a unique prior SC with unchanged
anchors for approved SC aliases. Raw ASR, rule IDs and SC provenance remain in
the hash-bound evidence sidecar. Normalization never identifies a speaker or
grants upload approval.

Before asking the user about every unusual word, inspect the clip's
`subtitleProofreading.automaticEdits` and `reviewGroups`. Avoid re-asking an already
confirmed mapping when its local evidence agrees; reopen it when the current
context contradicts the rule. Present repeated ambiguous terms once with all relevant
times, and present a likely foreign-audio span as one grouped issue rather than
inventing separate Chinese questions for each corrupted English word. Include the
matched SC text when available. Keep hesitation/sound effects distinct from words
that change identity, negation, numbers or the main claim.

The generated <=30-second review windows are advisory inputs for a multilingual
audio check, not completed listening or ASR results. This first stage does not
automatically run a second ASR, translate/delete playback, learn global rules from
all correction history, or revisit queued/published clips. Promote new reusable
aliases only with room/context restrictions and negative regression examples;
keep ambiguous short words and one-off full sentences source-bound.

### 1. Find and verify the source

- Use this search order for Sui recordings:
  1. `D:\files\videos\DDTV录播\25788785_岁己SUI` for current recordings and recent dates.
  2. `E:\EFiles\Evideo\DDTV录播-E\25788785_岁己SUI` when the date is old, the D-drive date folder is absent, or the recording has been archived.
  3. Only after both local roots have been checked, consider finding and downloading a Bilibili replay.
- Search the text sidecars in both roots before opening video: `.srt`, `.xml`, `.asr_meta.json`, and related metadata. Prefer a file/date candidate list (`rg -l` or `rg --count-matches`) over dumping every matching line.
- Search local `.srt`, `.xml`, `.asr_meta.json`, and related metadata before opening video. For old Sui topics, search years/months broadly and use ASR variants plus danmaku corrections (for example `CPU`, `12400F`, `3050`, `显卡`, `内存`, `任务管理器`, `拔智齿`).
- Use SRT for the streamer's words and XML for viewer reactions. Do not attribute danmaku text to the streamer.
- Expand a hit into an origin-to-reaction-to-close window. If the old SRT is unreliable, use a deliberately wide rough window and re-ASR only that clip before final boundary adjustment.
- Before manual or automatic selection, read `ownStreamClips.selectionPolicy` and its `roomOverrides[roomId].excludedCategories`. Honor the resolved global and room exclusions for new clips, old-recording clips and residual candidates. Sui excludes negative or controversial real-family relationships (arguments, cold wars, blame, financial disputes and private conflicts). Ordinary family mentions, childhood car rides and memories without conflict are allowed. Do not expand the rule just because a kinship word appears, or repackage an actual excluded conflict under another title.
- Do not apply blanket content exclusions. Treat films, advertisements, greetings, gifts, songs, and ordinary chat according to whether the requested task gives them independent value; only exclude a category when the task explicitly says so.

### 2. Add a queue task

Use the repository command, supplying source media, SRT, start/end seconds, title, description, and cover text:

```powershell
npm run manual:clips -- add `
  --media "D:\files\videos\DDTV录播\...\录播.flv" `
  --srt "D:\files\videos\DDTV录播\...\录播.srt" `
  --start 1234.5 --end 1356.0 `
  --title "标题" `
  --description "只陈述片中发生的事情" `
  --cover-text "第一行\n第二行"
```

Select the profile explicitly when appropriate:

```powershell
# 普通近期片，默认 profile
npm run manual:clips -- add ... --profile small_sui

# 跨年份旧录播或用户明确说“老岁片”
npm run manual:clips -- add ... --profile old_sui
```

`small_sui` uses the `【小岁】` upload prefix. `old_sui` uses the `老岁片 ` prefix and separate old-clip tags. The profile must not change subtitle size, font, two-stage copy-mode burn, cover source, or timing logic.

Add content tags for every clip so Bilibili search/collection can pick them up:
pass `--tags-extra "影之刃零,搞笑"` (comma or CJK-comma separated, deduplicated
automatically) with the game name from the stream title `《…》` and any fitting
mood tag. The mood whitelist (`src/scripts/content_tags.js`) currently carries
搞笑 / 高能 / 温情 / 翻唱 — extend that file rather than inventing ad-hoc tags.
The workspace manual-clip form has the same field (`tagsExtra`). Automatic AI
clips derive the same tags in `topic_clipper.js` from the stream title and the
clip transcript.

### 3. Cut and burn

Sui radio clips default to 200% danmaku alongside the normal bottom subtitles.
Follow `docs/manual-clip-queue.md#电台弹幕与帧率`: use the original window-bound
XML, and resample low/variable-rate decoded backgrounds to 30 fps **before**
rendering moving comments. Output-only frame duplication does not smooth already
burned comments. Verify the static radio tail's actual motion and frame intervals.

Run the worker after adding tasks:

```powershell
npm run manual:clips -- list
npm run manual:clips -- worker
```

The worker generates MP4, clipped SRT, burned subtitles, cover, JSON metadata, posting copy, and an isolated REVIEW entry. The standard media settings come from `ownStreamClips` and use the fast two-stage `copy` workflow; do not replace this with slow full re-encoding merely to solve a subtitle offset. Re-ASR is a targeted fallback for bad source subtitles, not the default for every clip.

GPU performance is the default media path for this repository. Read `config/production.json` or `config/default.json` through the project config loader; do not hardcode `libx264` in a new clipping script and do not ask the user to set `DANMAKU_CLIP_CONCURRENCY` or `DANMAKU_CLIP_FFMPEG_THREADS`. The configured path is `h264_nvenc` with `p4`, `subtitleHwaccel: cuda`, and the fast two-stage burn. The automatic resource scheduler samples the foreground process, running processes, NVIDIA telemetry, and host CPU, using the normal idle profile when the machine is free and reducing to `1` worker / `1` FFmpeg thread during game or high-load use. An NVENC/CUDA failure must use the existing `libx264` fallback and still produce burned subtitles when possible.

After a worker finishes, inspect the output JSON fields `resourceMode`, `ffmpegThreads`, `subtitleVideoEncoder`, and `subtitleHwaccel` when performance provenance matters. Performance thresholds are machine-specific and should be remeasured on the target host before changing production defaults; the queue-specific operational summary is in `docs/manual-clip-queue.md`.

### 4. Review and upload authorization

The normal state path is:

`pending_cut` -> `pending_review` -> `upload_queued`

`--auto-upload` changes the post-cut path to `upload_queued`; use it only when the user explicitly says no review is needed. For interactive/manual work, inspect the video, subtitle timing, title, description and cover, show the current preview to the user, and wait for their explicit final approval before uploading or replacing online media. An agent's own QA/review does not replace that approval; a general request to make a video for posting does not waive preview review. Further feedback leaves the new revision local and pending. After user approval:

```powershell
npm run manual:clips -- approve mcq-00001
```

Approval registers the short ID and enqueues it for the existing single-instance Bilibili worker. If the user says a task is already queued and will finish later, stop polling; do not repeatedly inspect upload status.

### 5. Automatic post-stream selection

For the live-end automatic path, inspect `REVIEW.md`. Run the optional `RESIDUAL_REVIEW.md`
audit only when the task calls for extra recall. Selection alone does not authorize
upload. An explicit configured authorization is the exception: when
`ownStreamClips.automaticPublication.mode` is `auto`, the room is in its allowlist,
and a new automatic artifact was generated after `activatedAt`, the pipeline may
enqueue its existing ID only after the final current-artifact review passes.
Both default and production currently use `off` for ordinary highlights.
The final review binds source evidence, actual media, subtitles, cover and public
copy, and the existing single upload worker revalidates that binding. Retain the
source recording for this asynchronous validation. Review uses complete retained
text, full media decoding and sampled final-video frames; unresolved listening or
motion-dependent questions still need human review. Read
[the automatic publication contract](../../../docs/clip-publication-policy.md#审核通过后自动投稿).

This authorization does not cover historical backfill, manual plan replay,
`clips:review` refresh, ID registration or an already uploaded ID. Keep pending
items under their existing IDs and use their supported review/rebuild commands;
only manually selected material without an ID needs a `manual_clip_queue` task.
Automatic enqueue failures and unknown outcomes belong in the existing complete
WeCom list. Show confirmed uploaded, queued, duplicate and pending states honestly;
duplicates point to the existing ID and need no additional approval. Do not send
individual success messages or BV links. Combine ordinary and precision results
in the final list, and do not override human changes made on Bilibili.

Keyword/topic clips have a separate policy, also currently off.
`clipTopics.automaticPublication` with `mode: auto`, `scope: configured_keywords`
and `policyVersion: topic-v1`. It covers the existing configured keyword source
rooms except `ignoredRoomIds`, not arbitrary clips or the own-stream allowlist.
Only freshly rendered preflight-`ready` finals generated after its `activatedAt`
may enter the same upload worker after a current bound final review passes.
Legacy `clipTopics.autoUpload` never supplies this authorization. Historical ID
imports, manual pending-candidate corrections and old-plan/group replay retain
their existing explicit review/enqueue path. Report outcomes only in the existing
topic list, with no per-success notification or BV link. Read
[the keyword publication contract](../../../docs/topic-event-editorial.md#关键词切片最终审核后自动投稿).

Read [references/auto-selection.md](references/auto-selection.md) for the staged selection design, scoring signals, diversity rules, and operational checks.

## Quality gates

- Preserve the complete setup, reaction, and closing sentence; do not start at the punchline.
- Keep source attribution correct: SRT is streamer speech, XML is viewer reaction.
- Verify the actual MP4 duration, subtitle first/last timestamps, and that subtitles are burned into the video.
- Make public descriptions factual and concise; keep internal selection reasons out of the description.
- Descriptions carry a clickable `@昵称` mention plus the livestream room link and no
  space.bilibili.com homepage link (the mention already leads there). `bilibili_upload.py`
  resolves the room owner's exact nickname + uid automatically from the room id
  (cached in `data/runtime/bilibili_room_mentions.json`; first resolution hits the
  Bilibili live API), appends `@昵称  直播间：https://live.bilibili.com/<roomId>` at
  upload time and converts the mention into a desc_v2 type-2 node. This works for any
  streamer without configuration — do not hand-write the line; note the registry
  streamer name may differ from the exact Bilibili nickname (e.g. 小栞 vs 栞栞Shiori),
  so always use the API-resolved name for mentions.
- Use the user's requested naming convention. Do not silently turn an old clip into `【小岁】`, and do not silently upload an unapproved task.
