"""Structured clip imports, including reserved IDs for unrendered candidates."""

import argparse
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any, Dict, List, Optional


def add_command(sub, handler) -> None:
    p = sub.add_parser("import-json", help="Import a generated clip JSON manifest into the short-id registry")
    p.add_argument("--manifest", required=True, help="批次 manifest 或单个切片 metadata JSON")
    p.add_argument("--review", default=None, help="仅作为人工审核链接保存，不参与机器解析")
    p.add_argument("--source", default="")
    p.add_argument("--tags", default="")
    p.add_argument("--prefix", default="")
    p.add_argument("--tid", type=int, default=None)
    p.add_argument("--state", default=None)
    p.add_argument("--label", default="")
    p.add_argument("--batch-id", default="")
    p.add_argument("--include-pending", action="store_true", help="Reserve IDs for persisted, unapproved metadata; never authorizes upload")
    p.add_argument("--new-only", action="store_true", help="Reject existing media or metadata instead of refreshing a registered edit")
    p.add_argument("--append-only", action="store_true", help="Grow one automatic review manifest without rewriting previously registered IDs")
    p.set_defaults(func=handler)


def _append_indices(path: Path, registry: Dict[str, Any], api: ModuleType):
    """Under the mutation lock, skip previous rows without revalidating or changing their approvals."""
    manifest = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(manifest, dict) or manifest.get("type") != "bilibili_clip_upload_manifest" or not manifest.get("clips"):
        raise ValueError("append requires a nonempty generated batch manifest")
    paths = {}
    for item in manifest["clips"]:
        index = item.get("reviewIndex") if isinstance(item, dict) else None
        if type(index) is not int or index < 1 or index in paths or not item.get("metadataPath"):
            raise ValueError("ambiguous append identity")
        paths[index] = api.normalize_path(path.parent / item["metadataPath"])
    if len(set(paths.values())) != len(paths):
        raise ValueError("duplicate append metadata")
    preserved = {}
    for record in registry["clips"].values():
        if not isinstance(record, dict) or record.get("manifestPath") != str(path):
            continue
        index = record.get("reviewIndex")
        if index not in paths or index in preserved or not api.paths_match(paths[index], record.get("metadataPath") or ""):
            raise ValueError("append cannot replace or omit an existing review index")
        preserved[index] = record["id"]
    return paths, preserved


def import_json(args: argparse.Namespace, api: ModuleType) -> int:
    """Called under the registry mutation lock; the API preserves CLI/test paths."""
    manifest_path = Path(args.manifest).expanduser().resolve()
    if not manifest_path.exists():
        print(f"[ERROR] upload manifest not found: {manifest_path}", file=sys.stderr)
        return 2
    append = bool(getattr(args, "append_only", False))
    registry = api.load_json(api.REGISTRY_PATH, api.default_registry())
    preserved = {}
    try:
        if append:
            if getattr(args, "new_only", False):
                raise ValueError("new-only cannot be combined with append-only")
            paths, preserved = _append_indices(manifest_path, registry, api)
        clips = api.load_upload_manifest(
            manifest_path, default_source=args.source or "", default_tags=api.parse_tags(args.tags),
            default_prefix=args.prefix or "", default_tid=int(args.tid or 21), review_path=args.review or "",
            allow_pending_review=bool(getattr(args, "include_pending", False)),
            **({"selected_indices": set(paths) - set(preserved)} if append else {}))
        if append and {clip["reviewIndex"] for clip in clips} != set(paths) - set(preserved):
            raise ValueError("incomplete append result")
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        print(f"[ERROR] cannot read upload JSON {manifest_path}: {exc}", file=sys.stderr)
        return 2
    if append and not clips:
        return _receipt(registry, [preserved[i] for i in paths], manifest_path, [])
    if not clips:
        print(f"[ERROR] no clips found in upload JSON: {manifest_path}", file=sys.stderr)
        return 2

    first = clips[0]
    source = str(args.source or first.get("source") or "").strip()
    # A generated JSON manifest is the source of truth for its reviewed upload
    # tags.  The CLI ``--tags`` value is a legacy fallback used by callers that
    # do not carry tags in the manifest; letting it override the manifest can
    # resurrect stale batch labels (for example a formal streamer name) in the
    # registry even when the clip metadata and Bilibili submission are correct.
    manifest_tags = api.parse_tags(first.get("tags") or [])
    tags = manifest_tags or api.parse_tags(args.tags)
    prefix = str(args.prefix or first.get("prefix") or "").strip()
    tid = int(args.tid or first.get("tid") or 21)
    state_path = Path(args.state).expanduser().resolve() if args.state else manifest_path.parent / "upload_state.json"
    review_value = args.review or first.get("reviewPath") or ""
    review_str = api.normalize_path(review_value) if review_value else ""
    manifest_str = api.normalize_path(manifest_path)
    state_str = api.normalize_path(state_path)
    batch_id = args.batch_id or api.batch_key(manifest_str, source, prefix, [] if append else tags, tid, state_str)
    if not append:
        api.normalize_registry_media_paths(registry)

    def find_existing_id(clip: Dict[str, Any]) -> Optional[int]:
        metadata_path = clip.get("metadataPath") or ""
        review_index = int(clip.get("reviewIndex") or clip.get("idx") or 0)
        media_path = clip.get("mediaPath") or clip.get("path") or ""
        for existing_id, record in registry.get("clips", {}).items():
            if not isinstance(record, dict):
                continue
            if metadata_path and api.paths_match(record.get("metadataPath") or "", metadata_path):
                return int(existing_id)
            if metadata_path and api.paths_match((record.get("precisionSelection") or {}).get("originalMetadataPath") or "", metadata_path):
                return int(existing_id)
            same_index = int(record.get("reviewIndex") or 0) == review_index
            same_media = bool(media_path) and api.paths_match(record.get("mediaPath") or "", media_path)
            if same_index and same_media and (record.get("manifestPath") == manifest_str
                                              or (review_str and record.get("reviewPath") == review_str)):
                return int(existing_id)
        return None

    ids: List[int] = []
    created = []
    for clip in clips:
        clip_id = find_existing_id(clip)
        if append and clip_id is not None:
            print(f"[ERROR] append conflicts with existing ID{clip_id}; no records changed", file=sys.stderr)
            return 2
        if getattr(args, "new_only", False):
            # Recheck under the registry lock, including edits moved to another manifest.
            if clip_id is None and clip.get("mediaPath"):
                clip_id = next((int(k) for k, old in registry["clips"].items()
                                if old.get("mediaPath") and api.paths_match(old["mediaPath"], clip["mediaPath"])), None)
            if clip_id is not None:
                print(f"[ERROR] already registered as ID{clip_id}; no edits imported", file=sys.stderr)
                return 2
        record_data = {
            "batchId": batch_id, "manifestPath": manifest_str,
            "metadataPath": api.normalize_path(clip["metadataPath"]) if clip.get("metadataPath") else "",
            "reviewPath": review_str or clip.get("reviewPath") or "", "statePath": state_str,
            "reviewPlanPath": clip.get("reviewPlanPath") or "",
            "source": clip.get("source") or source, "prefix": clip.get("prefix") or prefix,
            "tags": api.parse_tags(clip.get("tags") or tags), "tid": int(clip.get("tid") or tid),
            "title": clip.get("title") or "", "start": clip.get("start") or "00:00:00",
            "duration": clip.get("duration") or "00:00:00",
            "mediaPath": clip.get("mediaPath") or clip.get("path") or "",
            "coverPath": clip.get("coverPath") or clip.get("cover") or "",
            "selectionSource": clip.get("selectionSource") or "", "roomId": clip.get("roomId") or "",
            "publicationKind": clip.get("publicationKind") or "",
            "socialReviewRequired": bool(clip.get("socialReviewRequired")),
            "streamerName": clip.get("streamerName") or "", "description": clip.get("description") or "",
            "commentSuggestions": clip.get("commentSuggestions") if isinstance(clip.get("commentSuggestions"), list) else [],
            "coordinateCommentApproval": clip.get("coordinateCommentApproval"),
            "reviewIndex": int(clip.get("reviewIndex") or clip.get("idx") or len(ids) + 1),
            "sourceFormat": "json", "qaRequired": bool(clip.get("qaRequired")),
            "attributionRequired": bool(clip.get("attributionRequired")),
            "humanReviewRequired": bool(clip.get("humanReviewRequired")),
            "automaticPublicationRequired": bool(clip.get("automaticPublicationRequired")),
            "publicationIdentity": clip.get("publicationIdentity") or "",
            "reviewPending": bool(clip.get("reviewPending")),
            "reviewIssues": clip.get("reviewIssues") or [],
            "publicCopyPending": bool(clip.get("publicCopyPending")),
            "attributionStatus": clip.get("attributionStatus"),
            "srtPath": clip.get("srtPath") or "",
            "sourceMediaPath": clip.get("sourceMediaPath") or "",
            "pendingCut": bool(clip.get("pendingCut")), "candidateIndex": clip.get("candidateIndex") or "",
            "pendingRebuild": bool(clip.get("pendingRebuild")), "subtitleRevisionKind": clip.get("subtitleRevisionKind") or "",
            **{key: clip.get(key) for key in ("candidateSrtPath", "candidateRevision", "candidateSrtSha256")},
            "reviewPreview": clip.get("reviewPreview"),
            **({key: clip.get(key) for key in ("parts", "activityReviewRequired", "gameReviewRequired", "externalSubtitles", "subtitleLanguage", "collectionSectionId")}
               if clip.get("activityReviewRequired") or clip.get("gameReviewRequired") else {}),
        }
        if clip_id is None:
            created.append(record_data["reviewIndex"])
            clip_id = int(registry.get("nextClipId") or 1)
            registry["nextClipId"] = clip_id + 1
            registry.setdefault("clips", {})[str(clip_id)] = {
                "id": clip_id, "createdAt": api.now_iso(), "updatedAt": api.now_iso(),
                "status": "pending_rebuild" if clip.get("pendingRebuild") else (
                    "needs_review" if clip.get("reviewPending") else ("pending_cut" if clip.get("pendingCut") else "review")), **record_data,
            }
        else:
            record = registry["clips"][str(clip_id)]
            if record.get("precisionSelection") and not api.paths_match(record["metadataPath"], record_data["metadataPath"]):
                # Refreshing the ordinary manifest must not revert a selected precision revision or allocate a duplicate ID.
                ids.append(clip_id)
                continue
            if not record_data["reviewPlanPath"]:
                record_data["reviewPlanPath"] = record.get("reviewPlanPath") or ""
            for required in ("qaRequired", "attributionRequired", "humanReviewRequired", "activityReviewRequired", "gameReviewRequired", "socialReviewRequired", "automaticPublicationRequired"):
                if record.get(required) and not record_data.get(required):
                    record_data[required] = True
                    record_data["reviewPending"] = True
                    record_data["reviewIssues"].append(f"required review flag removed: {required}")
            if record.get("automaticPublicationAuthorization") and record.get("publicationIdentity") != record_data["publicationIdentity"]:
                record_data["reviewPending"] = True
                record_data["reviewIssues"].append("automatic publication source identity changed")
            if record.get("publicationIdentity") and (record.get("automaticPublicationAuthorization")
                    or record.get("status") in ("uploaded", "queued", "uploading")):
                record_data["publicationIdentity"] = record["publicationIdentity"]
            if not record_data["publicationIdentity"]:
                record_data["publicationIdentity"] = record.get("publicationIdentity") or ""
            # A stale preflight import must not erase an already rendered clip.
            if not clip.get("pendingCut") or not record.get("mediaPath"):
                if record.get("pendingCut") and not clip.get("pendingCut") and record.get("reviewPath"):
                    record.setdefault("candidateReviewPath", record["reviewPath"])
                if record.get("status") in ("review", "pending_cut", "pending_rebuild", "needs_review"):
                    record["status"] = "pending_rebuild" if clip.get("pendingRebuild") else (
                        "needs_review" if record_data["reviewPending"] else ("pending_cut" if clip.get("pendingCut") else "review"))
                record.update({"updatedAt": api.now_iso(), **record_data})
                if (record.get("status") == "review" and not clip.get("pendingCut")
                        and record_data["mediaPath"] and "SAFE_DELETE_BULK_CONFIRM_REQUIRED" in str(record.get("candidateError"))
                        and ".cut.lock" in str(record.get("candidateError"))):
                    record.pop("candidateError", None)
        ids.append(clip_id)

    if append:
        preserved.update(zip(created, ids))
        ids = [preserved[i] for i in paths]
    registry.setdefault("batches", {})[batch_id] = {
        "id": batch_id, "label": args.label or source,
        "createdAt": registry.get("batches", {}).get(batch_id, {}).get("createdAt") or api.now_iso(),
        "updatedAt": api.now_iso(), "manifestPath": manifest_str,
        "reviewPath": review_str or first.get("reviewPath") or "", "statePath": state_str,
        "source": source, "prefix": prefix, "tags": tags, "tid": tid, "clipIds": ids, "sourceFormat": "json",
    }
    api.save_json(api.REGISTRY_PATH, registry)
    return _receipt(registry, ids, manifest_path, created if append else None)


def _receipt(registry, ids, manifest_path, created):
    print(f"[OK] imported {len(ids)} clips from {manifest_path}")
    print("IDs:", ",".join(str(i) for i in ids))
    records = [registry["clips"][str(clip_id)] for clip_id in ids]
    print("REGISTRY_RESULT:", json.dumps({
        "clipIds": ids,
        **({"createdReviewIndices": created} if created is not None else {}),
        "clipIdsByReviewIndex": {str(record["reviewIndex"]): record["id"] for record in records},
        "reviewPendingByReviewIndex": {str(record["reviewIndex"]): bool(record.get("reviewPending")) for record in records},
        "reviewIssuesByReviewIndex": {str(record["reviewIndex"]): record.get("reviewIssues") or [] for record in records},
        "clipStatusByReviewIndex": {str(record["reviewIndex"]): record.get("status") for record in records},
    }, ensure_ascii=False))
    return 0
