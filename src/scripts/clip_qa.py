"""Content-bound quality gates; this module never grants upload authorization."""
import hashlib
import json
import math
import re
from pathlib import Path
try:
    from .clip_auto_publication import validate_publication_review, validate_saved_authorization
except ImportError:
    from clip_auto_publication import validate_publication_review, validate_saved_authorization


def _file_digest(value):
    digest = hashlib.sha256()
    with Path(value).open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def validate_metadata_qa(metadata):
    return _validate_metadata_qa(metadata)


def validate_precision_metadata_qa(metadata, baseline):
    """Check a manual precision revision and its fully reviewed baseline separately.

    This grants no publication authority. The precision command requires a separate
    user preview approval; automatic queue validation still uses validate_metadata_qa.
    """
    revision = metadata.get("precisionRevision") or {}
    required = ("qaRequired", "attributionRequired", "humanReviewRequired", "automaticPublicationRequired")
    if (revision.get("status") != "pending_review" or (metadata.get("creativeResult") or {}).get("status") != "edited"
            or metadata.get("qaRequired") is not True
            or any(baseline.get(key) is True and metadata.get(key) is not True for key in required)):
        raise ValueError("manual precision review requires a current revision and preserved publication gates")
    validate_metadata_qa(baseline)
    audio = metadata.get("audioQa") or {}
    creative = metadata.get("creativeResult") or {}
    if (metadata.get("preRenderHold") or metadata.get("sourceExpansionRequest") or metadata.get("storyRepairRequest")
            or "source_window_incomplete" in str(creative.get("reason") or "")
            or any(row.get("stage") == "source_window_incomplete" for row in creative.get("history", []) if isinstance(row, dict))
            or audio and (audio.get("status") != "passed" or audio.get("issues"))):
        raise ValueError("manual precision source or audio review is unresolved")
    return _validate_metadata_qa(metadata, automatic=False)


def _validate_metadata_qa(metadata, *, automatic=True):
    if metadata.get('mode') == 'keyword_topic_bundle' or metadata.get('candidateBundle'):
        try:
            from .precision_bundle_review import validate_bundle
        except ImportError:
            from precision_bundle_review import validate_bundle
        validate_bundle(metadata)
    if metadata.get("type") == "social_post_video":
        try:
            from .social_post_review import validate_social_post_review
        except ImportError:
            from social_post_review import validate_social_post_review
        validate_social_post_review(metadata)
        return
    if metadata.get("coverSelection") and metadata.get("uploadReady") is not True:
        raise ValueError("manually edited cover requires a fresh final review")
    if metadata.get("type") == "stream_game_submission":
        try:
            from .stream_game_review import validate_game_review
        except ImportError:
            from stream_game_review import validate_game_review
        validate_game_review(metadata)
        return
    if metadata.get("type") == "stream_activity_submission" or (metadata.get("output") or {}).get("parts"):
        try:
            from .stream_activity_review import validate_activity_review
        except ImportError:
            from stream_activity_review import validate_activity_review
        validate_activity_review(metadata)
        return
    duration_approval = metadata.get("durationApproval")
    bounds = metadata.get("window") or {}
    rejection = metadata.get("originalSelectionRejection") or {}
    if (duration_approval and (duration_approval.get("authority") != "user" or not str(duration_approval.get("note") or "").strip()
            or any(duration_approval.get(key) != bounds.get(key) for key in ("start", "end")))):
        raise ValueError("long-clip approval does not match the source window")
    if (rejection.get("reason") == "duration_out_of_bounds" and not metadata.get("selectionRejection")
            and bounds.get("end", 0) - bounds.get("start", 0) > rejection.get("maxClipSeconds", float("inf"))
            and not duration_approval):
        raise ValueError("a restored long clip requires explicit duration approval")
    draft = metadata.get("renderedSubtitles")
    if draft:
        if (metadata.get("rebuildRequired") or draft.get("renderedSha256") != draft.get("sha256")
                or draft.get("renderedRevision") != draft.get("revision")):
            raise ValueError("current subtitle revision needs rendering before upload")
        if (_file_digest(draft.get("path")) != draft.get("sha256")
                or _file_digest((metadata.get("output") or {}).get("srtPath")) != draft.get("sha256")):
            raise ValueError("rendered subtitles differ from the saved revision")
    if (metadata.get("clipIntent") or {}).get("needsHumanReview") and not metadata.get("ownStreamHumanReview"):
        raise ValueError("检测到别切意图，需人工核对语境后决定是否切片")
    if metadata.get("publicCopyPending"):
        raise ValueError("clip public copy is pending; generate and review publishing copy before upload")
    output = metadata.get("output") or {}
    if output.get("mediaError") or output.get("coverError"):
        raise ValueError(f"clip media/cover generation failed: {output.get('mediaError') or output.get('coverError')}")
    if metadata.get("ownStreamHumanReview"):
        validate_human_review(metadata)
        return
    if automatic and metadata.get("automaticPublicationRequired"):
        validate_publication_review(metadata)
    if metadata.get("mode") == "own_stream_fun_review" and metadata.get("uploadReady") is False:
        raise ValueError("own-stream clip is not upload ready")
    candidate = metadata.get("candidate") or {}
    copy = metadata.get("copy") or {}
    # Old recall-only batches promoted the internal event directly into title.
    if (metadata.get("mode") == "own_stream_fun_review"
            and candidate.get("selectionSource") == "recall_pool_fallback"
            and str(candidate.get("event") or "").strip()
            and str(copy.get("title") or "").strip() == str(candidate["event"]).strip()
            and not candidate.get("description") and not candidate.get("coverText")):
        raise ValueError("clip title is an internal recall event; repair publishing copy before upload")
    if not metadata.get("qaRequired"):
        validate_attribution(metadata)
        return
    validate_attribution(metadata)
    qa = metadata.get("qaResult") or {}
    if qa.get("version") != 1 or qa.get("status") != "passed" or metadata.get("uploadReady") is not True:
        raise ValueError("clip AI quality review has not passed")
    output = metadata.get("output") or {}
    copy = metadata.get("copy") or {}
    hashes = {"video": _file_digest(output.get("mediaPath")), "cover": _file_digest(output.get("coverPath")),
              "subtitles": _file_digest(output.get("srtPath")),
              "copy": hashlib.sha256("\0".join(str(copy.get(key) or "") for key in
                                               ("title", "coverText", "description")).encode("utf-8")).hexdigest()}
    if hashes != qa.get("digests"):
        raise ValueError("clip artifacts changed after AI quality review")


def validate_attribution(metadata):
    if not metadata.get("attributionRequired"):
        return
    review = metadata.get("attributionReview") or {}
    if review.get("version") != 1 or review.get("status") != "passed" or metadata.get("uploadReady") is not True:
        raise ValueError("clip actor attribution review has not passed")
    copy = metadata.get("copy") or {}
    digest = hashlib.sha256("\0".join(str(copy.get(key) or "") for key in
        ("title", "coverText", "description")).encode("utf-8")).hexdigest()
    if digest != review.get("artifactCopyDigest"):
        raise ValueError("clip public copy changed after actor attribution review")
    window = metadata.get("window") or {}
    bounds = {key: window.get(key) for key in ("start", "end")}
    if (any(not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) for value in bounds.values())
            or bounds["end"] <= bounds["start"] or bounds != review.get("artifactWindow")):
        raise ValueError("clip source window changed after actor attribution review")
    output = metadata.get("output") or {}
    artifacts = {"video": _file_digest(output.get("mediaPath")), "subtitles": _file_digest(output.get("srtPath"))}
    if artifacts != review.get("artifactDigests"):
        raise ValueError("clip video or subtitles changed after actor attribution review")


def validate_human_review(metadata):
    review = metadata.get("ownStreamHumanReview") or {}
    if (metadata.get("mode") not in ("own_stream_fun_review", "local_review", "topic_candidate_manual_cut", "manual_clip_queue", "cross_room_collab") or metadata.get("selectionRejection")
            or metadata.get("uploadReady") is not True or review.get("version") != 1
            or review.get("status") != "approved" or review.get("authority") != "human"
            or not str(review.get("note") or "").strip()):
        raise ValueError("explicit, complete human review is required")
    window = metadata.get("window") or {}
    bounds = {key: window.get(key) for key in ("start", "end")}
    if (any(not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) for value in bounds.values())
            or bounds["start"] < 0 or bounds["end"] <= bounds["start"] or bounds != review.get("artifactWindow")):
        raise ValueError("clip window changed after human review")
    output = metadata.get("output") or {}
    copy = metadata.get("copy") or {}
    hashes = {"video": _file_digest(output.get("mediaPath")), "subtitles": _file_digest(output.get("srtPath")),
              "cover": _file_digest(output.get("coverPath")), "copy": hashlib.sha256("\0".join(
                  str(copy.get(key) or "") for key in ("title", "coverText", "description")).encode("utf-8")).hexdigest()}
    if not output.get("burnedSubtitles") or hashes != review.get("digests"):
        raise ValueError("clip artifacts changed after human review")
    if (metadata.get("mode") == "cross_room_collab" or metadata.get("type") == "cross_room_collab"
            or (review.get("source") or {}).get("kind") == "cross_room_collab"):
        try:
            from .clip_collab_review import validate_collab_review
        except ImportError:
            from clip_collab_review import validate_collab_review
        validate_collab_review(metadata, review, _file_digest)
        return
    if "verifiedEditPlan" in review or (metadata.get("manualRevisionSource") or {}).get("kind") == "verified_editorial":
        try:
            from .clip_publication_duplicates import _bound_editorial
        except ImportError:
            from clip_publication_duplicates import _bound_editorial
        plan = metadata.get("editPlan")
        if not isinstance(plan, dict) or not _bound_editorial({"id": review.get("clipId")}, metadata, plan):
            raise ValueError("verified editorial plan changed after human review")
    source = metadata.get("source") or {}
    recorded = review.get("source") or {}
    media = Path(source.get("mediaPath") or "").resolve()
    stat = media.stat()
    actual = {"mediaPath": str(media), "mediaBytes": str(stat.st_size), "mediaMtimeNs": str(stat.st_mtime_ns),
              "srtPath": str(Path(source.get("srtPath") or "").resolve()), "srtSha256": _file_digest(source.get("srtPath")),
              "xmlPath": str(Path(source["xmlPath"]).resolve()) if source.get("xmlPath") else None,
              "xmlSha256": _file_digest(source["xmlPath"]) if source.get("xmlPath") else None}
    if actual != recorded:
        raise ValueError("source changed after human review")


def validate_visible_subtitles(output):
    for item in [output, *(output.get("parts") or [])]:
        path = item.get("srtPath")
        if path and Path(path).is_file():
            text = Path(path).read_text(encoding="utf-8-sig")
            if re.search(r'\[\s*(?:UNKNOWN|SPEAKER[_ -]?\d+|未知说话人)(?:\s+[+-]?[\d.\s]+)?\s*\]', text, re.I):
                raise ValueError("成片字幕含未识别说话人标签，请移除标签并重新烧录")


def validate_registry_qa(groups):
    errors = []
    for group in groups:
        for clip in group:
            if clip.get("reviewPending"):
                errors.append(f"clip ID{clip.get('id', '?')} needs review: {'; '.join(clip.get('reviewIssues') or [])}")
                continue
            metadata_path = clip.get("metadataPath")
            if not metadata_path:
                if clip.get("qaRequired") or clip.get("attributionRequired") or clip.get("humanReviewRequired") or clip.get("activityReviewRequired") or clip.get("gameReviewRequired") or clip.get("socialReviewRequired") or clip.get("automaticPublicationRequired") or clip.get("automaticPublicationAuthorization"):
                    errors.append("reviewed clip is missing metadataPath")
                continue
            if not Path(metadata_path).exists() and not (clip.get("qaRequired") or clip.get("attributionRequired") or clip.get("humanReviewRequired") or clip.get("activityReviewRequired") or clip.get("gameReviewRequired") or clip.get("socialReviewRequired") or clip.get("automaticPublicationRequired") or clip.get("automaticPublicationAuthorization")):
                continue
            try:
                metadata = json.loads(Path(metadata_path).read_text(encoding="utf-8-sig"))
                validate_visible_subtitles(metadata.get("output") or {})
                if clip.get("socialReviewRequired") or metadata.get("type") == "social_post_video":
                    try:
                        from .social_post_review import social_registry_errors
                    except ImportError:
                        from social_post_review import social_registry_errors
                    social_errors = social_registry_errors(clip, metadata)
                    if social_errors:
                        raise ValueError('; '.join(social_errors))
                if clip.get("automaticPublicationRequired") and metadata.get("automaticPublicationRequired") is not True:
                    raise ValueError("required final publication review was removed")
                if clip.get("automaticPublicationAuthorization"):
                    validate_publication_review(metadata)
                    validate_saved_authorization(metadata, clip)
                if clip.get("activityReviewRequired") and metadata.get("type") != "stream_activity_submission":
                    raise ValueError("required activity review was removed")
                if clip.get("gameReviewRequired") and metadata.get("type") != "stream_game_submission":
                    raise ValueError("required game review was removed")
                if clip.get("qaRequired") and not metadata.get("qaRequired"):
                    raise ValueError("required AI quality review was removed")
                if clip.get("attributionRequired") and not metadata.get("attributionRequired"):
                    raise ValueError("required actor attribution review was removed")
                if clip.get("humanReviewRequired") and not metadata.get("ownStreamHumanReview"):
                    raise ValueError("required human review was removed")
                if clip.get("humanReviewRequired") and metadata["ownStreamHumanReview"].get("clipId") != clip.get("id"):
                    raise ValueError("human review belongs to a different clip ID")
                validate_metadata_qa(metadata)
                if metadata.get("qaRequired") or metadata.get("attributionRequired") or metadata.get("ownStreamHumanReview") or metadata.get("automaticPublicationRequired") or metadata.get("type") == "stream_game_submission" or clip.get("activityReviewRequired") or clip.get("gameReviewRequired"):
                    expected = {"title": metadata["copy"]["title"], "description": metadata["copy"]["description"],
                                "mediaPath": metadata["output"]["mediaPath"], "coverPath": metadata["output"]["coverPath"]}
                    for key, value in expected.items():
                        actual = clip.get(key)
                        same = Path(actual).resolve() == Path(value).resolve() if key.endswith("Path") and actual else actual == value
                        if not same:
                            raise ValueError(f"registry {key} differs from reviewed artifact")
                    if (clip.get("activityReviewRequired") or clip.get("gameReviewRequired")) and (clip.get("parts") != metadata["output"]["parts"]
                        or clip.get("collectionSectionId") != metadata["upload"]["collectionSectionId"]):
                        raise ValueError("registry multipart pages or collection differ from reviewed artifact")
                    if metadata.get("type") == "stream_game_submission" and (clip.get("gameReviewRequired") is not True
                        or clip.get("externalSubtitles") is not True or clip.get("subtitleLanguage") != metadata["upload"]["subtitleLanguage"]):
                        raise ValueError("registry game review or external subtitle settings differ from reviewed artifact")
            except (OSError, ValueError, TypeError, KeyError) as error:
                errors.append(f"clip quality gate {metadata_path}: {error}")
    return errors
