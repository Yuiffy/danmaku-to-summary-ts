"""Narrow human approval for a separately edited version of an uploaded clip.

This is deliberately distinct from a title conflict or an external peer check.
The approval is scoped to one queue job, two IDs and two concrete media files.
"""

from pathlib import Path
import re
try:
    from .clip_qa import _file_digest
    from .clip_publication_duplicates import _purpose, _source_keys, _overlaps, _ranges
except ImportError:
    from clip_qa import _file_digest
    from clip_publication_duplicates import _purpose, _source_keys, _overlaps, _ranges


def _identity(api, clip):
    path = Path(clip.get('mediaPath') or '')
    if not path.is_file() or path.stat().st_size == 0:
        raise ValueError('人工放行需要两条可核对的本地成片')
    meta = Path(clip.get('metadataPath') or '')
    metadata = api.load_json(meta, {}) if meta.is_file() else {}
    if _purpose(clip, metadata) != ('ordinary',) or clip.get('parts'):
        raise ValueError('人工重合放行仅用于单段普通切片')
    return metadata, {'id': clip['id'], 'videoSha256': _file_digest(path),
                      'metadataSha256': _file_digest(meta) if meta.is_file() else None,
                      'title': api.full_title(clip), 'mediaPath': str(path.resolve()),
                      'ranges': [list(pair) for pair in _ranges(clip, metadata)]}


def _bind(api, registry, clip, peer_id, reason):
    peer = registry['clips'].get(str(peer_id))
    receipt = (peer or {}).get('uploadState') or {}
    if (not peer or peer.get('id') == clip.get('id') or peer.get('status') != 'uploaded'
            or not receipt.get('bvid') or peer.get('id') != peer_id):
        raise ValueError('人工放行必须指定另一条已有 B 站回执的投稿编号')
    if (clip.get('status') == 'uploaded' or clip.get('reviewPending') or clip.get('pendingCut')
            or clip.get('pendingRebuild') or clip.get('bvid') or clip.get('aid')
            or (clip.get('uploadState') or {}).get('bvid') or (clip.get('uploadState') or {}).get('aid')):
        raise ValueError('只能放行审核完成、尚未投稿的新版本')
    if not isinstance(reason, str) or not reason.strip() or len(reason) > 1000:
        raise ValueError('人工放行须填写两版的区别或单独投稿理由')
    if receipt.get('mediaPath') and Path(receipt['mediaPath']).resolve() != Path(peer.get('mediaPath') or '').resolve():
        raise ValueError('旧稿本地成片与原投稿回执不一致，请先核对原稿')
    current, new = _identity(api, clip)
    old, prior = _identity(api, peer)
    if new['videoSha256'] == prior['videoSha256']:
        raise ValueError('相同视频文件不能通过重合放行重复投稿')
    if not (_source_keys(clip, current) & _source_keys(peer, old) and _overlaps(new['ranges'], prior['ranges'])):
        raise ValueError('这两条没有命中本账号素材重合，请核对旧编号或使用普通投稿')
    return {'version': 1, 'authority': 'user', 'reason': reason.strip(), 'current': new,
            'previous': prior, 'previousBvid': receipt['bvid']}


def requested(api, registry, ids, args):
    """Web's advanced enqueue command forwards the exact operator note."""
    note = str(getattr(args, 'note', '') or '').strip()
    peer_id = getattr(args, 'allow_overlap_with', None)
    match = re.fullmatch(r'允许与\s*#([1-9]\d{0,8})\s*重合[：:]\s*(.+)', note, re.DOTALL)
    if match:
        if peer_id is not None and peer_id != int(match[1]):
            raise ValueError('两处人工放行旧稿编号不同')
        peer_id, note = int(match[1]), match[2]
    if peer_id is None:
        return None
    if (len(ids) != 1 or getattr(args, 'automatic', False) or getattr(args, 'force', False)
            or getattr(args, 'expected_candidate_drafts', None)):
        raise ValueError('仅支持人工单条入队时指定重合旧稿，不能搭配强制重投或待制作修订')
    clip = registry['clips'][str(ids[0])]
    if clip.get('status') in ('queued', 'uploading'):
        raise ValueError('不能改变已入队任务的重合授权')
    return {**_bind(api, registry, clip, peer_id, note), 'acceptedAt': api.now_iso()}


def verify(api, registry, clips, job):
    saved = (job or {}).get('sourceOverlapReview')
    if saved is None:
        return None
    if (not isinstance(saved, dict) or len(clips) != 1 or job.get('clipIds') != [clips[0].get('id')]
            or job.get('automaticPublication') or job.get('allowDuplicateTitle') or not saved.get('acceptedAt')):
        raise ValueError('人工放行只能用于原单条任务')
    bound = _bind(api, registry, clips[0], saved['previous']['id'], saved['reason'])
    if {**bound, 'acceptedAt': saved['acceptedAt']} != saved:
        raise ValueError('原稿或新版已变化，请重新核对并授权')
    return bound['current']['id'], bound['previous']['id']
