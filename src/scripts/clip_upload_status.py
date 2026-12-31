"""Read-only upload progress presentation for the registry facade."""
import json
try:
    from .clip_upload_progress import read_progress, format_progress
except ImportError:
    from clip_upload_progress import read_progress, format_progress


def status_snapshot(api, ids=None):
    """Synchronize receipts without overwriting a concurrent review or enqueue."""
    handle = api.acquire_queue_mutation_lock()
    try:
        registry = api.load_json(api.REGISTRY_PATH, api.default_registry())
        clips = registry.get('clips', {})
        if ids is None:
            ids = sorted(int(key) for key in clips)
        changed = api.normalize_registry_media_paths(registry)
        # sync_clip_statuses only replaces top-level fields on the requested rows.
        before = {str(i): dict(clips[str(i)]) for i in ids if str(i) in clips}
        api.sync_clip_statuses(registry, ids)
        if changed or any(clips[key] != old for key, old in before.items()):
            api.save_json(api.REGISTRY_PATH, registry)
        return registry, ids
    finally:
        api.release_queue_mutation_lock(handle)


def show_clips(args, api):
    registry, ids = status_snapshot(api, api.parse_int_list(args.ids))
    for clip_id in ids:
        clip = registry.get('clips', {}).get(str(clip_id))
        if not clip:
            print(f'[MISSING] {clip_id}')
            continue
        progress = read_progress(clip)
        print(json.dumps({**clip, **({'uploadProgress': progress} if progress else {})},
                         ensure_ascii=False, indent=2))
    return 0


def show_job_progress(job, registry):
    for clip_id in job.get('clipIds', []):
        clip = registry.get('clips', {}).get(str(clip_id)) or {}
        progress = read_progress(clip)
        if progress:
            print(f'  progress ID {clip_id}: {format_progress(progress)}')
