"""Recheck the inputs and composed render accepted by the multi-room reviewer."""
import json
import math
from pathlib import Path


def _same(a, b):
    return bool(a and b and Path(a).resolve() == Path(b).resolve())


def validate_collab_review(metadata, review, digest):
    binding = review.get('source') or {}
    source, collab = metadata.get('source') or {}, metadata.get('collab') or {}
    burned = collab.get('burnedSubtitles') or {}
    output = metadata['output']
    hashes = collab.get('sha256') or {}
    draft = metadata.get('candidateSubtitles')
    if (metadata.get('type') != 'cross_room_collab' or metadata.get('mode') != 'cross_room_collab'
            or binding.get('kind') != 'cross_room_collab' or binding.get('version') != 1
            or metadata.get('qaRequired') is not True or metadata.get('rebuildRequired')
            or source.get('multiSource') is not True or source.get('primaryId') != binding.get('primaryId')
            or source.get('dossierSha256') != binding.get('dossierSha256')
            or burned.get('mode') != 'burned' or not _same(burned.get('path'), output.get('srtPath'))
            or hashes.get('srt') != burned.get('sha256') or hashes.get('srt') != review['digests']['subtitles']
            or hashes.get('media') != review['digests']['video']
            or draft and (draft.get('sha256') != hashes.get('srt') or not _same(draft.get('path'), burned.get('path')))):
        raise ValueError('collab render or burned subtitle binding changed')
    paths = [source['dossierPath'], collab['planPath'], collab['timelinePath'], collab['technicalReviewPath']]
    files = binding.get('files') or []
    if len(files) != len(paths) or any(not _same(f['path'], p) or digest(p) != f['sha256'] for f, p in zip(files, paths)):
        raise ValueError('collab dossier, cut plan, timeline or render result changed')

    inputs = {s['id']: s for s in source['inputs']}
    snapshots = binding['inputs']
    if (len(inputs) < 2 or len(inputs) != len(source['inputs']) or len(inputs) != len(snapshots)
            or inputs.keys() != {s['id'] for s in snapshots} or source['primaryId'] not in inputs):
        raise ValueError('collab camera list changed')
    for row in snapshots:
        origin = inputs[row['id']]
        stat = Path(origin['mediaPath']).stat()
        if (not _same(origin['mediaPath'], row['mediaPath']) or row['roomId'] != origin['roomId']
                or str(stat.st_size) != row['mediaBytes'] or str(stat.st_mtime_ns) != row['mediaMtimeNs']
                or digest(row['srtPath']) != row['srtSha256']
                or row['xmlPath'] and digest(row['xmlPath']) != row['xmlSha256']):
            raise ValueError('collab source changed after review: ' + row['id'])

    plan = json.loads(Path(collab['planPath']).read_text(encoding='utf-8-sig'))
    shots = [{k: s[k] for k in ('sourceId', 'start', 'end')} for s in plan['shots']]
    duration = metadata['duration']
    if (plan['dossierSha256'] != source['dossierSha256'] or shots != binding['shots']
            or {s['sourceId'] for s in shots} != inputs.keys()
            or not math.isclose(sum(s['end'] - s['start'] for s in shots), duration, abs_tol=.002)
            or review['artifactWindow'] != {'start': 0, 'end': duration}):
        raise ValueError('collab shot list or composed duration changed')


def collab_source_ranges(clip, metadata):
    """Return original clock intervals per camera, never a common 0..duration range."""
    review = metadata.get('ownStreamHumanReview') or {}
    binding = review.get('source') or {}
    if (metadata.get('mode') != 'cross_room_collab' or metadata.get('uploadReady') is not True
            or review.get('status') != 'approved' or review.get('clipId') != clip.get('id')
            or binding.get('kind') != 'cross_room_collab'):
        return []
    return [(item, [(shot['start'], shot['end']) for shot in binding['shots'] if shot['sourceId'] == item['id']])
            for item in binding['inputs']]
