#!/usr/bin/env python
"""
B站批量切片投稿脚本（防重复版）

用法:
  python batch_upload.py --manifest <上传JSON路径> [选项]
  python batch_upload.py --review <REVIEW.md路径> [选项]  # 历史兼容

选项:
  --manifest   结构化上传 manifest 或单个切片 metadata JSON
  --review     历史 REVIEW.md 路径（JSON 模式下不参与机器解析）
  --source     来源描述（如：岁己SUI 直播《悠哉悠哉夜晚》2026-06-18）
  --tags       标签（逗号分隔，默认：小岁,虚拟主播,直播切片,岁AI切片）
  --prefix     标题前缀（默认：【小岁】）
  --tid        分区（默认：21=日常）
  --delay      额外稿间隔秒数（默认：0；同账号每5分钟最多5次真实初始化）
  --skip       跳过指定序号（逗号分隔，如：1,2,3）
  --only       只上传指定序号（逗号分隔，如：5,6,7）
  --force      允许本次明确授权的修正版跳过同标题查重并重新投稿
  --dry-run    只查重不实际上传
  --state      状态文件路径（默认：同目录下 upload_state.json）
  --rate-limit-wait     B站提示上传过快后的等待秒数（默认：120）
  --rate-limit-retries  B站提示上传过快后的最大重试次数（默认：5）

核心防重复逻辑:
  1. 上传前：通过搜索 API + member archives 实时列表双重查同名稿件
  2. 同标题只记录为 title_conflict，不写入已上传状态，等待人工核对
  3. 只有显式 --force 才跳过同标题查重，允许授权的修正版重新投稿
  4. 406 错误：全账号等待10分钟；结果不明确时先对账，不探测或盲目重投
  5. 状态持久化：每传完一个立即写 state，中途 kill 也能保留记录
  6. member archives 是实时的（不走搜索索引），作为查重主力的可靠来源
"""

import sys
import os
import json
import asyncio
import argparse
import re
import time
import datetime
import subprocess
from pathlib import Path


def save_upload_state(state_path, state):
    """Preserve subtitle updates made while the next large video is uploading."""
    import clip_upload_registry as registry_api
    handle = registry_api.acquire_queue_mutation_lock()
    try:
        path = Path(state_path)
        latest = registry_api.load_json(path, {})
        for index, current in state.get('done', {}).items():
            previous = latest.get('done', {}).get(index) or {}
            if current.get('bvid') != previous.get('bvid'):
                continue
            if current.get('subtitleStatus') == 'complete' and previous.get('subtitleStatus') != 'complete':
                continue
            for key in ('subtitleStatus', 'subtitleTaskPath', 'subtitleError', 'subtitlePages'):
                if key in previous:
                    current[key] = previous[key]
        registry_api.save_json(path, state)
    finally:
        registry_api.release_queue_mutation_lock(handle)

INTERNAL_REVIEW_LABEL_RE = re.compile(r'^\[(?:模型全量|模型分块|弹幕热度|本地规则)\]\s*')
REVIEW_SCORE_SUFFIX_RE = re.compile(r'\s+\|\s+\d+(?:\.\d+)?分\s*$')

# 添加项目路径
PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(PROJECT_ROOT, 'src', 'scripts'))

from config_loader import get_config, find_secrets_path
from bilibili_upload import attach_video_to_collection, extract_room_id, get_collection_section_id
from bilibili_upload import MentionVideoMeta, prepare_room_description
from clip_upload_progress import UploadProgress
from clip_upload_replay import append_replay
from clip_upload_cancel import UploadControl, UploadCancelled
from clip_upload_pacing import UploadPacing, PreuploadRateLimited, UploadPaused, paced_uploader_type, http_status
from bilibili_api import Credential, video_uploader, Picture, video, get_client
from clip_upload_manifest import load_upload_manifest, find_review_manifest
from clip_upload_input import load_queued_upload_clips
from clip_upload_description import (
    clean_generated_description, split_source_description, build_clip_time_range, build_desc, resolve_upload_prefix, editorial_source_range,
)
from clip_coordinate_comments import publish_coordinate_comments
import requests
from clip_submission_recovery import (find_intent, clear_intent, intent_key, reconcile_intent,
    validate_queue_submission, SubmissionRecoveryPending, SubmissionRecoveryConflict)

ACCOUNT_MID = 412141275
DEFAULT_RATE_LIMIT_WAIT = 120
DEFAULT_RATE_LIMIT_RETRIES = 5
BILIBILI_SUBMISSION_RATE_LIMIT_CODE = 137022


def hidden_subprocess_kwargs():
    """Prevent ffmpeg/ffprobe from flashing a console on Windows."""
    if os.name == 'nt' and hasattr(subprocess, 'CREATE_NO_WINDOW'):
        return {'creationflags': subprocess.CREATE_NO_WINDOW}
    return {}


def infer_room_id(clips, explicit_room_id=None):
    """Resolve the source room from an explicit option or generated media path."""
    if explicit_room_id:
        return str(explicit_room_id).strip()
    for clip in clips or []:
        room_id = str(clip.get('roomId') or clip.get('room_id') or '').strip()
        if room_id:
            return room_id
    for clip in clips or []:
        room_id = extract_room_id(clip.get('path'))
        if room_id:
            return room_id
    return None


def strip_review_score_suffix(value):
    """Remove the recommendation score appended after a REVIEW media path."""
    return REVIEW_SCORE_SUFFIX_RE.sub('', str(value or '')).strip()


def validate_video_stream(filepath):
    """Reject media where the container duration is carried by audio only."""
    try:
        probe = subprocess.run(
            [
                'ffprobe', '-v', 'error', '-select_streams', 'v:0',
                '-show_entries', 'stream=duration,nb_frames',
                '-of', 'json', filepath,
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
            **hidden_subprocess_kwargs(),
        )
        streams = (json.loads(probe.stdout).get('streams') or [])
        if not streams:
            return False, 'no video stream'
        stream = streams[0]
        video_duration = float(stream.get('duration') or 0)
        frames = int(stream.get('nb_frames') or 0)
        if video_duration < 3 or frames < 10:
            return False, f'video too short ({video_duration:.2f}s, {frames} frames)'
        return True, ''
    except Exception as error:
        return False, f'video validation failed: {error}'


def build_credential(room_id=None, streamer_name=None, source_desc=None, prefix=None):
    secrets_path = find_secrets_path()
    with open(secrets_path, 'r', encoding='utf-8-sig') as f:
        secrets = json.load(f)
    cookie_str = secrets.get('bilibili', {}).get('cookie', '')
    if not cookie_str:
        print("[ERROR] 未找到B站Cookie")
        sys.exit(1)
    cookies = {}
    for item in cookie_str.split(';'):
        item = item.strip()
        if '=' in item:
            k, v = item.split('=', 1)
            cookies[k.strip()] = v.strip()
    return Credential(
        sessdata=cookies.get('SESSDATA', ''),
        bili_jct=cookies.get('bili_jct', ''),
        buvid3=cookies.get('buvid3', ''),
        dedeuserid=cookies.get('DedeUserID', str(ACCOUNT_MID)),
        ac_time_value=cookies.get('ac_time_value', ''),
    )


class ArchiveLookupUnavailable(RuntimeError):
    """The archive lookup is unknown; an incomplete result cannot authorize upload."""


def fetch_member_archive_rows(cookie_str, mid=ACCOUNT_MID, pages=5):
    """通过 member API 实时查询已上传稿件列表（零延迟，不走搜索索引）。"""
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': cookie_str,
        'Referer': 'https://member.bilibili.com/'
    }
    rows = []
    for pn in range(1, pages + 1):
        try:
            r = requests.get(
                'https://member.bilibili.com/x/web/archives',
                params={'mid': mid, 'pn': pn, 'ps': 50, 'typeid': 0, 'status': 'all'},
                headers=headers,
                timeout=15,
            )
            data = r.json()
            if data.get('code') != 0:
                raise ArchiveLookupUnavailable(f"archive lookup unavailable: API code={data.get('code')}")
            payload = data.get('data')
            if not isinstance(payload, dict) or not isinstance(payload.get('arc_audits'), list):
                raise ArchiveLookupUnavailable("archive lookup unavailable: malformed archive response")
            audits = payload['arc_audits']
            if not audits:
                break
            for a in audits:
                arc = a.get('Archive', {})
                title = arc.get('title', '')
                bvid = arc.get('bvid', '')
                if title and bvid:
                    rows.append({
                        'title': title,
                        'bvid': bvid,
                        'aid': arc.get('aid'),
                        'state': arc.get('state'),
                        'pubdate': arc.get('pubdate') or arc.get('ctime') or 0,
                    })
        except Exception as e:
            raise ArchiveLookupUnavailable(f"archive lookup unavailable on page {pn}: {e}") from e
    return rows


def fetch_member_archives(cookie_str, mid=ACCOUNT_MID, pages=5, warn_duplicate_titles=None):
    """返回 {title: bvid} 字典；同标题多条时保留最新一条并打印告警。"""
    rows = fetch_member_archive_rows(cookie_str, mid=mid, pages=pages)
    warn_duplicate_titles = set(warn_duplicate_titles or [])
    by_title = {}
    for row in rows:
        by_title.setdefault(row['title'], []).append(row)

    existing = {}
    for title, items in by_title.items():
        items.sort(key=lambda x: int(x.get('pubdate') or 0), reverse=True)
        existing[title] = items[0]['bvid']
        if len(items) > 1 and title in warn_duplicate_titles:
            bvids = ', '.join(f"{item['bvid']}(state={item.get('state')})" for item in items[:5])
            print(f"  [DUP-WARN] 创作中心发现同标题 {len(items)} 条: {title[:60]} -> {bvids}")
    return existing


def search_existing_titles(cookie_str, keyword="小岁"):
    """通过搜索 API 查找已上传的视频标题，用于查重。"""
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': cookie_str,
        'Referer': 'https://search.bilibili.com'
    }
    existing = {}  # title -> bvid
    for page in range(1, 4):
        try:
            r = requests.get(
                'https://api.bilibili.com/x/web-interface/search/type',
                params={
                    'search_type': 'video',
                    'keyword': keyword,
                    'order': 'pubdate',
                    'page': page,
                },
                headers=headers,
                timeout=15,
            )
            data = r.json()
            if data.get('code') != 0:
                break
            results = (data.get('data') or {}).get('result') or []
            if not results:
                break
            for item in results:
                # 只保留本账号的
                if item.get('mid') == ACCOUNT_MID:
                    title = re.sub(r'<[^>]+>', '', item.get('title', ''))
                    existing[title] = item.get('bvid', '')
            time.sleep(1)  # 搜索间隔
        except Exception as e:
            print(f"  [WARN] 搜索第{page}页失败: {e}")
            break
    return existing


async def probe_upload_available(credential):
    """Compatibility export: availability probes are disabled, not a health receipt."""
    return True, ''


def is_submission_rate_limit_error(message):
    """Match Bilibili's submit API rate-limit code without relying on wording."""
    return bool(
        re.search(
            rf'(?<!\d){BILIBILI_SUBMISSION_RATE_LIMIT_CODE}(?!\d)',
            str(message or ''),
        )
    )


def is_rate_limit_message(message):
    text = str(message or '')
    return (
        is_submission_rate_limit_error(text)
        or '上传视频过快' in text
        or '稍作休息' in text
        or 'too fast' in text.lower()
    )


def same_path(a, b):
    if not a or not b:
        return False
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def state_record_matches_upload(record, full_title, media_path=''):
    if not isinstance(record, dict):
        return False
    # A title-only match is not proof that this local media was uploaded.
    # Older state files used these sources as if they were successful uploads;
    # force the next run through the explicit title-conflict path instead.
    if record.get('source') in ('search_dup', 'already_exists', 'title_conflict'):
        return False
    if record.get('bvid') or record.get('aid') or record.get('cid'):
        recorded_path = record.get('mediaPath') or ''
        return bool(recorded_path and media_path and same_path(recorded_path, media_path))
    return False


def record_title_conflict(state, clip, full_title, bvid='', online_title='', reason='', review_path=''):
    """Persist a title collision without pretending the local media succeeded."""
    clip_key = str(clip['idx'])
    state.setdefault('done', {}).pop(clip_key, None)
    state.setdefault('got_406', {}).pop(clip_key, None)
    state.setdefault('title_conflicts', {})[clip_key] = {
        'title': full_title,
        'onlineTitle': online_title or full_title,
        'bvid': bvid or '',
        'source': 'title_conflict',
        'reason': reason or '线上已有同标题稿件，尚未核对是否为同一媒体',
        'reviewPath': review_path or clip.get('reviewPath') or '',
        'mediaPath': clip.get('path') or '',
    }


def fetch_archive_detail(cookie_str, bvid):
    """Fetch stable archive identifiers and current online title for an uploaded video."""
    if not bvid:
        return {}
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': cookie_str,
        'Referer': 'https://member.bilibili.com/'
    }
    try:
        r = requests.get(
            'https://member.bilibili.com/x/vupre/web/archive/view',
            params={'bvid': bvid, 'topic_grey': 1},
            headers=headers,
            timeout=15,
        )
        data = r.json()
        if data.get('code') != 0:
            print(f"  [WARN] archive detail 返回 code={data.get('code')}: {data.get('message', '')}")
            return {}
        payload = data.get('data') or {}
        archive = payload.get('archive') or {}
        videos = payload.get('videos') or []
        first_video = videos[0] if videos else {}
        return {
            'bvid': archive.get('bvid') or bvid,
            'aid': archive.get('aid'),
            'cid': first_video.get('cid'),
            'onlineTitle': archive.get('title') or '',
        }
    except Exception as e:
        print(f"  [WARN] 查询稿件详情失败 {bvid}: {e}")
        return {}


def enrich_upload_result(result, cookie_str):
    if not isinstance(result, dict) or not result.get('bvid'):
        return result
    detail = fetch_archive_detail(cookie_str, result.get('bvid'))
    for key in ('bvid', 'aid', 'cid', 'onlineTitle'):
        if detail.get(key):
            result[key] = detail[key]
    return result


async def wait_for_upload_available(credential, wait_seconds, max_retries):
    """Compatibility export; real SDK initializations now own admission and waiting."""
    return True, ''


def parse_review(review_path):
    """解析 REVIEW.md，提取切片列表。
    预期格式: 序号. 标题 | 开始时间 | 时长 | 文件路径，来源单独占一行
    """
    clips = []
    selection_source_by_idx = {}
    cover_by_idx = {}
    with open(review_path, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            # 匹配 "1. 标题 | 00:44:48 | 00:04:19 | 路径"
            m = re.match(r'^(\d+)\.\s*(.+?)\s*\|\s*(\d{2}:\d{2}:\d{2})\s*\|\s*(\d{2}:\d{2}:\d{2})\s*\|?\s*(.+)?$', line)
            if m:
                idx = int(m.group(1))
                title = INTERNAL_REVIEW_LABEL_RE.sub('', m.group(2).strip(), count=1)
                start = m.group(3).strip()
                dur = m.group(4).strip()
                path = strip_review_score_suffix(m.group(5)) if m.group(5) else ''
                clips.append({
                    'idx': idx,
                    'title': title,
                    'start': start,
                    'duration': dur,
                    'path': path,
                    'cover': '',
                })
                continue
            source_match = re.match(r'^\s*来源:\s*(.+?)\s*$', line)
            if source_match and clips:
                selection_source_by_idx[clips[-1]['idx']] = source_match.group(1).strip()
                continue
            cover_match = re.match(r'^\s*封面:\s*(.+?)\s*$', line)
            if cover_match and clips:
                cover_by_idx[clips[-1]['idx']] = cover_match.group(1).strip()

    for clip in clips:
        clip['selectionSource'] = selection_source_by_idx.get(clip['idx'], '')
        clip['cover'] = cover_by_idx.get(clip['idx'], '')
    return clips


def parse_upload_manifest(manifest_path, source='', tags=None, prefix='', tid=21, review_path='', selected_indices=None):
    """Parse structured upload JSON into the historical uploader clip shape."""
    return load_upload_manifest(
        manifest_path,
        default_source=source,
        default_tags=tags or [],
        default_prefix=prefix,
        default_tid=tid,
        review_path=review_path,
        selected_indices=selected_indices,
    )


def find_existing_cover(clip):
    """Prefer generated title covers over a plain frame grab."""
    explicit = (clip.get('cover') or '').strip()
    if explicit and os.path.exists(explicit):
        return explicit

    filepath = clip.get('path') or ''
    if filepath:
        base, _ = os.path.splitext(filepath)
        candidates = [
            f'{base}_cover.jpg',
            f'{base}_cover.png',
            os.path.join(os.path.dirname(filepath), f'cover_{clip["idx"]:02d}_sui.jpg'),
            os.path.join(os.path.dirname(filepath), f'cover_{clip["idx"]:02d}.jpg'),
        ]
        metadata_paths = [clip.get('metadataPath') or '', f'{base}.json']
        for metadata_path in metadata_paths:
            if not metadata_path or not os.path.exists(metadata_path):
                continue
            try:
                with open(metadata_path, 'r', encoding='utf-8') as f:
                    metadata = json.load(f)
                cover_path = ((metadata.get('output') or {}).get('coverPath') or '').strip()
                if cover_path:
                    candidates.insert(0, cover_path)
            except Exception:
                pass
        for candidate in candidates:
            if candidate and os.path.exists(candidate):
                return candidate
    return None


def load_generated_description(clip):
    return load_description_source(clip)[0]


def load_description_source(clip):
    """Read the reviewed copy and any verified source interval from the same revision."""
    filepath = (clip.get('path') or '').strip()
    explicit_metadata_path = (clip.get('metadataPath') or '').strip()
    if not filepath and not explicit_metadata_path:
        return '', None

    base, _ = os.path.splitext(filepath)
    metadata_paths = [explicit_metadata_path, f'{base}.json' if filepath else '']
    for metadata_path in metadata_paths:
        if not metadata_path or not os.path.exists(metadata_path):
            continue
        try:
            with open(metadata_path, 'r', encoding='utf-8') as f:
                metadata = json.load(f)
            description = ((metadata.get('copy') or {}).get('description') or '').strip()
            if description:
                return description, editorial_source_range(metadata) if metadata_path == explicit_metadata_path else None
        except (OSError, UnicodeError, json.JSONDecodeError, AttributeError):
            pass

    if not filepath:
        return '', None
    copy_path = f'{base}_投稿文案.md'
    if os.path.exists(copy_path):
        try:
            with open(copy_path, 'r', encoding='utf-8') as f:
                content = f.read()
            match = re.search(r'^##\s*简介\s*$\s*(.*?)(?=^##\s|\Z)', content, re.MULTILINE | re.DOTALL)
            if match:
                return match.group(1).strip(), None
        except (OSError, UnicodeError):
            pass
    return '', None


async def upload_one(clip, credential, prefix, tags, tid, source_desc, collection_section_id=None, before_submit=None, pacing=None):
    """上传单个切片，返回结果 dict"""
    import clip_upload_registry as registry_api
    quality_errors = registry_api.clip_upload_enqueue.quality_policy_errors(registry_api, [{**clip, 'prefix': prefix}])
    if quality_errors:
        print('  [QUALITY_POLICY] ' + '; '.join(quality_errors))
        return {'idx': clip['idx'], 'title': clip['title'], 'status': 'quality_policy_hold', 'error': '; '.join(quality_errors)}
    full_title = f"{prefix}{clip['title']}"
    filepath = clip['path']

    if not filepath or not os.path.exists(filepath):
        print(f"  [SKIP] 文件不存在: {filepath}")
        return {'idx': clip['idx'], 'title': full_title, 'status': 'no_file'}

    parts = clip.get('parts') or [{'mediaPath': filepath, 'title': full_title}]
    if clip.get('gameReviewRequired') or clip.get('activityReviewRequired'):
        from bilibili_upload_capabilities import validate_upload_parts
        try:
            validate_upload_parts(parts, require_subtitles=bool(clip.get('gameReviewRequired')))
        except Exception as error:
            return {'idx': clip['idx'], 'title': full_title, 'status': 'capability_blocked', 'error': str(error)[:300]}
    for part in parts:
        video_ok, video_error = validate_video_stream(part['mediaPath'])
        if not video_ok:
            print(f"  [ERROR] 拒绝上传异常视频: {video_error}")
            return {'idx': clip['idx'], 'title': full_title, 'status': 'invalid_video', 'error': video_error}

    generated_description, source_range = load_description_source(clip)
    desc = generated_description if clip.get('parts') else build_desc(
        clip['title'],
        source_desc,
        clip['start'],
        clip['duration'],
        generated_description,
        source_kind=clip.get('publicationKind', ''),
        source_range=source_range,
    )
    desc = await append_replay(desc, clip, source_desc)
    nodes = None
    if clip.get('publicationKind') != 'social_post' and not clip.get('socialReviewRequired'):
        desc, nodes = prepare_room_description(desc, clip.get('roomId'))
    size_mb = os.path.getsize(filepath) / (1024 * 1024)
    print(f"  文件: {os.path.basename(filepath)} ({size_mb:.1f}MB)")

    # 优先使用标准流程生成的标题封面；没有时才临时截第一帧兜底。
    cover_tmp = os.path.join(os.path.dirname(filepath), f'_tmp_cover_{clip["idx"]}.jpg')
    cover_path = find_existing_cover(clip)
    cleanup_cover_tmp = False
    try:
        if cover_path:
            print(f"  封面: {os.path.basename(cover_path)}")
            cover = Picture.from_file(cover_path)
        else:
            subprocess.run([
                'ffmpeg', '-i', filepath, '-vframes', '1',
                '-q:v', '2', cover_tmp, '-y', '-loglevel', 'error'
            ], check=True, timeout=30, **hidden_subprocess_kwargs())
            cover_path = cover_tmp
            cleanup_cover_tmp = True
            print(f"  [WARN] 未找到标题封面，临时截取第一帧")
            cover = Picture.from_file(cover_tmp)
    except Exception as e:
        print(f"  [WARN] 截取封面失败: {e}")
        cover = None

    if cover is None:
        print(f"  [ERROR] 无法创建封面，跳过")
        return {'idx': clip['idx'], 'title': full_title, 'status': 'no_cover'}

    # 创建投稿页
    pages = [video_uploader.VideoUploaderPage(path=part['mediaPath'], title=part['title'],
        description=part.get('description') or ('' if clip.get('parts') else desc)) for part in parts]

    progress = None
    try:
        meta_type = MentionVideoMeta if nodes else video_uploader.VideoMeta
        meta = meta_type(
            tid=tid, title=full_title, desc=desc, cover=cover,
            **({'desc_v2_nodes': nodes} if nodes else {}),
            tags=tags, original=False, source="直播切片",
            **({"subtitle": {"open": 1, "lan": clip.get("subtitleLanguage") or "zh-CN"}}
               if clip.get("externalSubtitles") else {}),
        )
        uploader_type = (paced_uploader_type(video_uploader.VideoUploader, pacing, pages, before_submit)
                         if pacing else video_uploader.VideoUploader)
        control = UploadControl(clip['queueJobId'], clip['path']) if clip.get('queueJobId') else None
        if control:
            uploader_type = control.uploader_type(uploader_type)
        uploader = uploader_type(
            pages=pages, meta=meta, credential=credential,
            # SDK auto-selection can choose an expired CDN certificate.
            line=video_uploader.Lines.BDA2,
        )
        if before_submit and not pacing:
            before_submit()
        print(f"  开始上传...")
        progress = UploadProgress(pages, filepath, event_sink=(
            lambda name, index: pacing.record('submit_start' if name == 'PRE_SUBMIT' else 'part_complete',
                                              'submit' if name == 'PRE_SUBMIT' else 'page', part_index=index)
        ) if pacing else None)
        result = await control.run(uploader, progress) if control else await progress.run(uploader)

        if result and isinstance(result, dict) and result.get('bvid'):
            bvid = result['bvid']
            if pacing:
                pacing.record('archive_complete', 'submit', 200)
            print(f"  ✅ 成功: {bvid}")
            # 清理临时封面
            if cleanup_cover_tmp:
                try: os.remove(cover_tmp)
                except: pass
            # VideoUploader commonly returns only a bvid.  Do not attach the
            # collection here: aid/cid are frequently unavailable until the
            # archive detail endpoint catches up.  upload_one_guarded enriches
            # this result first, then attaches it.
            upload_result = {
                'idx': clip['idx'],
                'title': full_title,
                'status': 'ok',
                'bvid': bvid,
                'cover': cover_path,
            }
            for key in ('aid', 'cid', 'collectionSectionId', 'collectionStatus', 'collectionError'):
                if key in result:
                    upload_result[key] = result[key]
            return upload_result
        else:
            if pacing:
                pacing.record('upload_failed', 'unknown')
            print(f"  ❌ 上传返回无效结果: {result}")
            if cleanup_cover_tmp:
                try: os.remove(cover_tmp)
                except: pass
            return {'idx': clip['idx'], 'title': full_title, 'status': 'fail'}
    except UploadCancelled as e:
        print(str(e), flush=True)
        return {'idx': clip['idx'], 'title': full_title, 'status': 'cancelled'}
    except Exception as e:
        err = str(e)
        if cleanup_cover_tmp:
            try: os.remove(cover_tmp)
            except: pass
        if isinstance(e, UploadPaused):
            print('  [UPLOAD_PAUSED] 全账号投稿已暂停，等待人工处理')
            return {'idx': clip['idx'], 'title': full_title, 'status': 'rate_limited',
                    'errorCode': 'manual_pause', 'errorStage': 'preupload', 'error': err}
        if pacing and not isinstance(e, PreuploadRateLimited):
            pacing.record('upload_failed', progress.failure_stage if progress else 'unknown', http_status(e))
        if is_submission_rate_limit_error(err):
            print(
                f"  [RATE_LIMIT] B站投稿限频（错误码 "
                f"{BILIBILI_SUBMISSION_RATE_LIMIT_CODE}），交回队列延迟重试"
            )
            return {
                'idx': clip['idx'],
                'title': full_title,
                'status': 'rate_limited',
                'error': err[:500],
                'errorCode': BILIBILI_SUBMISSION_RATE_LIMIT_CODE,
            }
        if isinstance(e, PreuploadRateLimited):
            print('  [RATE_LIMIT_406] stage=preupload; 全账号等待600秒，停止本批次')
            return {'idx': clip['idx'], 'title': full_title, 'status': 'rate_limited',
                    'errorCode': 406, 'errorStage': 'preupload', 'error': err}
        if http_status(e) == 406:
            print('  [RATE_LIMIT_406] submission outcome requires reconciliation; account cooldown 600s')
            print(f"  ❌ 406 错误（可能已上传成功，需查搜索确认）")
            return {'idx': clip['idx'], 'title': full_title, 'status': 'got_406'}
        else:
            print(f"  ❌ 错误: {err[:200]}")
            return {'idx': clip['idx'], 'title': full_title, 'status': 'error', 'error': err[:200]}


async def upload_one_guarded(
    clip,
    credential,
    prefix,
    tags,
    tid,
    source_desc,
    cookie_str,
    rate_limit_wait,
    rate_limit_retries,
    collection_section_id=None,
    allow_duplicate_title=False,
    before_submit=None,
    pacing=None,
):
    full_title = f"{prefix}{clip['title']}"
    collection_section_id = clip.get('collectionSectionId') or collection_section_id
    if collection_section_id is None:
        collection_section_id = get_collection_section_id(
            room_id=clip.get('roomId') or extract_room_id(clip.get('path')),
            streamer_name=clip.get('streamerName'), source_desc=source_desc,
            title=full_title, prefix=prefix,
            publication_kind=clip.get('publicationKind'), media_path=clip.get('path'),
        )

    async def enrich_and_attach(result):
        """Resolve archive ids before attaching to a collection.

        A newly submitted archive often has no ``aid``/``cid`` in the uploader
        response, even though the member archive detail endpoint is ready a few
        moments later.  Attaching before this step silently skipped every such
        upload.
        """
        result = enrich_upload_result(result, cookie_str)
        if result.get('bvid'):
            await attach_video_to_collection(
                result,
                credential,
                collection_section_id=collection_section_id,
            )
            # Coordinate comments are a separate, opt-in side effect.  They
            # run only after the archive has a confirmed aid and their own
            # journal makes each suggestion idempotent across worker restarts.
            try:
                result['coordinateComments'] = await publish_coordinate_comments(
                    clip, result, credential, get_config()
                )
            except Exception as error:
                # A comment failure must never turn a successful video upload
                # into a media retry.  Keep a visible outcome in upload state.
                result['coordinateComments'] = {
                    'status': 'failed', 'items': [], 'error': str(error)[:300]
                }
            if clip.get('externalSubtitles'):
                from game_subtitle_upload import after_upload
                try:
                    result = await after_upload(clip, result, credential, cookie_str)
                except Exception as error:
                    result['subtitleStatus'] = 'failed'
                    result['subtitleError'] = str(error)[:300]
        return result

    if not allow_duplicate_title:
        archives_before = fetch_member_archives(cookie_str, warn_duplicate_titles={full_title})
        if full_title in archives_before:
            bvid = archives_before[full_title]
            print(f"  [CONFLICT] 上传前发现同标题已存在，需人工核对: {bvid}")
            return enrich_upload_result({
                'idx': clip['idx'], 'title': full_title, 'status': 'title_conflict', 'bvid': bvid,
            }, cookie_str)
    result = await upload_one(clip, credential, prefix, tags, tid, source_desc,
                              collection_section_id=collection_section_id,
                              before_submit=before_submit, pacing=pacing)
    if result.get('status') == 'ok' and result.get('bvid'):
        return await enrich_and_attach(result)
    if result['status'] != 'got_406':
        return result
    print('  [406处理] 等待15秒后只查稿件确认，不发送可用性探测')
    await asyncio.sleep(15)
    archives_now = fetch_member_archives(cookie_str, warn_duplicate_titles={full_title})
    if full_title in archives_now:
        result.update(status='ok_after_406', bvid=archives_now[full_title])
        if pacing:
            pacing.record('archive_complete', 'reconciliation', 200)
        return await enrich_and_attach(result)
    print('  [STOP] automatic submission outcome unknown; reconcile the existing attempt before retrying')
    return result


async def main():
    parser = argparse.ArgumentParser(description='B站批量切片投稿（防重复版）')
    parser.add_argument('--review', default=None, help='历史 REVIEW.md 路径（JSON manifest 模式下不参与机器解析）')
    parser.add_argument('--manifest', default=None, help='结构化上传 manifest 或单个切片 metadata JSON')
    parser.add_argument('--source', default='', help='来源描述')
    parser.add_argument('--tags', default='', help='标签')
    parser.add_argument('--prefix', default='', help='标题前缀')
    parser.add_argument('--streamer-name', default=None, help='主播名，用于合集路由')
    parser.add_argument('--room-id', default=None, help='直播间号，用于合集路由；未提供时从媒体路径识别')
    parser.add_argument('--collection-section-id', type=int, default=None, help='本次投稿指定的合集小节 ID')
    parser.add_argument('--tid', type=int, default=None, help='分区ID')
    parser.add_argument('--delay', type=int, default=0, help='额外上传间隔秒数；账号滚动5分钟最多5次初始化')
    parser.add_argument('--skip', default='', help='跳过序号（逗号分隔）')
    parser.add_argument('--only', default='', help='只传指定序号（逗号分隔）')
    parser.add_argument('--force', action='store_true', help='允许明确授权的修正版跳过同标题查重并重新投稿')
    parser.add_argument('--automatic-job', default=None, help='Revalidate a running automatic job immediately before each submission')
    parser.add_argument('--queue-job', default=None, help='Running reviewed queue job for safe submission reconciliation')
    parser.add_argument('--queue-ids', default=None, help='Stable registry IDs for this running queue group; bypass mutable batch exports')
    parser.add_argument('--dry-run', action='store_true', help='只查重不上传')
    parser.add_argument('--state', default=None, help='状态文件路径')
    parser.add_argument('--rate-limit-wait', type=int, default=DEFAULT_RATE_LIMIT_WAIT, help='B站提示上传过快后的等待秒数')
    parser.add_argument('--rate-limit-retries', type=int, default=DEFAULT_RATE_LIMIT_RETRIES, help='B站提示上传过快后的最大重试次数')
    args = parser.parse_args()

    if args.queue_ids is not None and (not args.manifest or not args.queue_job):
        parser.error('--queue-ids requires --manifest and --queue-job')
    if not args.review and not args.manifest:
        parser.error('必须提供 --manifest 或 --review')
    if args.review and not args.manifest:
        structured = find_review_manifest(args.review)
        if structured:
            args.manifest = str(structured)
        else:
            with open(args.review, encoding='utf-8-sig') as review_file:
                if '<!-- own-stream-review:v2;' in review_file.read():
                    print('[ERROR] generated review requires its JSON upload manifest')
                    return 1

    tag_override = [t.strip() for t in args.tags.split(',') if t.strip()]
    if args.manifest:
        try:
            clips = load_queued_upload_clips(args.queue_ids, args.queue_job) if args.queue_ids is not None else parse_upload_manifest(
                args.manifest,
                source=args.source,
                tags=tag_override,
                prefix=args.prefix,
                tid=args.tid or 21,
                review_path=args.review or '',
                selected_indices={int(value) for value in args.only.split(',') if value.strip()} if args.only else None,
            )
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            print(f'[ERROR] 无法读取上传资料: {exc}')
            return 1
        except ValueError as exc:
            print(f'[ERROR] 上传资料校验失败: {exc}')
            return 1
        if not clips:
            print('[ERROR] 上传 JSON 中未找到切片')
            return 1
        args.source = args.source or clips[0].get('source') or ''
        args.prefix = resolve_upload_prefix(args.prefix, clips[0].get('prefix'))
        # Queue IDs bind reviewed arrays; the comma-delimited CLI copy is lossy.
        tags = clips[0].get('tags') if args.queue_ids is not None else tag_override or clips[0].get('tags')
        tags = tags or ['小岁', '虚拟主播', '直播切片', '岁AI切片']
        args.tid = args.tid or int(clips[0].get('tid') or 21)
        args.streamer_name = args.streamer_name or clips[0].get('streamerName') or None
        args.room_id = args.room_id or clips[0].get('roomId') or None
        args.review = args.review or clips[0].get('reviewPath') or args.manifest
        print(f"[INFO] 从{'队列 ID' if args.queue_ids is not None else '上传 JSON'}解析到 {len(clips)} 个切片: {args.queue_ids or args.manifest}")
    else:
        clips = parse_review(args.review)
        if not clips:
            print("[ERROR] REVIEW.md 中未找到切片")
            return 1
        if not args.source:
            print('[ERROR] REVIEW.md 模式必须提供 --source')
            return 1
        args.prefix = args.prefix or '【小岁】'
        tags = tag_override or ['小岁', '虚拟主播', '直播切片', '岁AI切片']
        args.tid = args.tid or 21
        print(f"[INFO] 从 REVIEW.md 解析到 {len(clips)} 个切片")

    args.tags = ','.join(tags)
    skip_set = set()
    if args.skip:
        skip_set = {int(x) for x in args.skip.split(',') if x.strip()}
    only_set = None
    if args.only:
        only_set = {int(x) for x in args.only.split(',') if x.strip()}

    review_titles = {f"{args.prefix}{clip['title']}" for clip in clips}

    # 状态文件
    state_path = args.state or os.path.join(os.path.dirname(args.review), 'upload_state.json')
    state = {}
    if os.path.exists(state_path):
        with open(state_path, 'r', encoding='utf-8') as f:
            state = json.load(f)
        print(f"[INFO] 加载状态文件: {state_path}（已有 {len(state.get('done', {}))} 个记录）")

    # 读取 cookie
    secrets_path = find_secrets_path()
    with open(secrets_path, 'r', encoding='utf-8-sig') as f:
        secrets = json.load(f)
    cookie_str = secrets.get('bilibili', {}).get('cookie', '')

    # === 第1步：查重（member archives 实时列表 + 搜索 API 双重查）===
    print(f"\n=== 第1步：查重 ===")
    # member archives 是实时的，不走搜索索引，作为主力查重来源
    existing = fetch_member_archives(cookie_str, warn_duplicate_titles=review_titles)
    print(f"[INFO] member archives 查到 {len(existing)} 个稿件")
    # 搜索 API 作为补充（能查到更早的历史稿件）
    search_keyword = args.prefix.strip('【】')
    search_existing = search_existing_titles(cookie_str, search_keyword)
    print(f"[INFO] 搜索 API 查到本账号 {len(search_existing)} 个视频")
    # 合并：member archives 优先（实时）
    search_existing.update(existing)
    existing = search_existing
    print(f"[INFO] 合并后共 {len(existing)} 个已知稿件")

    # 过滤要上传的切片
    to_upload = []
    title_conflicts = []
    skipped_state = []
    skipped_arg = []
    skipped_review_dup = []
    planned_titles = set()
    for clip in clips:
        full_title = f"{args.prefix}{clip['title']}"

        # 跳过参数
        if clip['idx'] in skip_set:
            skipped_arg.append(clip)
            continue
        if only_set and clip['idx'] not in only_set:
            skipped_arg.append(clip)
            continue

        # 状态文件查重
        done_record = state.get('done', {}).get(str(clip['idx']))
        if done_record is not None and not args.force:
            if state_record_matches_upload(done_record, full_title, clip.get('path') or ''):
                skipped_state.append(clip)
                continue
            old_title = done_record.get('title') if isinstance(done_record, dict) else ''
            print(f"  [{clip['idx']}] WARN 忽略标题不匹配的旧状态: {old_title} != {full_title}")
        elif done_record is not None and args.force:
            print(f"  [{clip['idx']}] [FORCE] 忽略已有状态，准备重新投稿: {full_title}")

        if not args.force and find_intent(state, clip)[1]:
            try:
                from .clip_automatic_retry import consume_reconciled_intent
            except ImportError:
                from clip_automatic_retry import consume_reconciled_intent
            reconciled = bool(args.automatic_job and not args.dry_run
                and consume_reconciled_intent(state, clip, args.automatic_job))
            if not reconciled and not args.dry_run:
                try:
                    submission_clip = {**clip, 'prefix': args.prefix, 'source': args.source, 'tags': tags, 'tid': args.tid}
                    reconciled = reconcile_intent(state, submission_clip, full_title, args.queue_job or args.automatic_job,
                        lambda: fetch_member_archive_rows(cookie_str))
                except SubmissionRecoveryConflict as error:
                    print(f"[STOP] {error}")
                    return 2
                except (SubmissionRecoveryPending, ArchiveLookupUnavailable) as error:
                    print(f"[WAIT] submission outcome unknown: {error}")
                    return 2
            if not reconciled:
                print(f"  [STOP] automatic submission outcome unknown for #{clip['idx']}; inspect the existing attempt")
                return 2
            save_upload_state(state_path, state)
            print(f"  [RECOVERED] #{clip['idx']}: complete archive lookup confirms no prior submission; retrying the bound media")

        if full_title in planned_titles:
            print(f"  [{clip['idx']}] SKIP (REVIEW 内同标题重复): {full_title}")
            skipped_review_dup.append(clip)
            continue

        # 搜索查重
        if full_title in existing and not args.force:
            bvid = existing[full_title]
            existing_result = enrich_upload_result(
                {'idx': clip['idx'], 'title': full_title, 'status': 'title_conflict', 'bvid': bvid},
                cookie_str,
            )
            print(f"  [{clip['idx']}] CONFLICT (线上同标题，未确认媒体): {full_title} -> {bvid}")
            title_conflicts.append(clip)
            record_title_conflict(
                state,
                clip,
                full_title,
                bvid=existing_result.get('bvid') or bvid,
                online_title=existing_result.get('onlineTitle') or full_title,
                review_path=args.review,
            )
            continue
        if full_title in existing and args.force:
            print(f"  [{clip['idx']}] [FORCE] 忽略线上同标题稿件，准备重新投稿: {existing[full_title]}")

        to_upload.append(clip)
        planned_titles.add(full_title)

    print(
        f"\n[INFO] 同标题冲突(待核对): {len(title_conflicts)} | "
        f"跳过(状态已完成): {len(skipped_state)} | "
        f"跳过(REVIEW重复): {len(skipped_review_dup)} | "
        f"跳过(参数): {len(skipped_arg)} | 待上传: {len(to_upload)}"
    )

    # 保存查重结果到状态
    save_upload_state(state_path, state)

    if args.dry_run:
        print("\n[DRY-RUN] 不实际上传。")
        for clip in to_upload:
            print(f"  [{clip['idx']}] {args.prefix}{clip['title']}")
        return 2 if title_conflicts else 0

    if not to_upload:
        print("\n[INFO] 没有需要上传的切片。")
        return 2 if title_conflicts else 0

    room_id = infer_room_id(to_upload, args.room_id)
    if room_id:
        print(f"[INFO] 根据切片媒体路径识别直播间: {room_id}")
    else:
        print("[WARN] 未识别到直播间号，将按来源文本回退判断合集")

    credential = build_credential(
        room_id=room_id,
        streamer_name=args.streamer_name,
        source_desc=args.source,
        prefix=args.prefix,
    )
    pacing = UploadPacing(getattr(credential, 'dedeuserid', None) or ACCOUNT_MID)

    # === 第2步：上传 ===
    print(f"\n=== 第2步：开始上传（间隔 {args.delay}s）===")
    print("[INFO] 凭证已创建\n")

    collection_section_id = args.collection_section_id
    if collection_section_id is not None and collection_section_id <= 0:
        parser.error('--collection-section-id must be positive')
    results = []
    for i, clip in enumerate(to_upload):
        clip['roomId'] = clip.get('roomId') or room_id
        clip['streamerName'] = clip.get('streamerName') or args.streamer_name
        clip['queueJobId'] = args.queue_job
        full_title = f"{args.prefix}{clip['title']}"
        print(f"[{i+1}/{len(to_upload)}] #{clip['idx']} {full_title}")
        created_intent = False

        def before_submit():
            nonlocal created_intent
            import clip_upload_registry as registry_api
            current_errors = registry_api.clip_upload_enqueue.quality_policy_errors(registry_api, [{**clip, 'prefix': args.prefix}])
            if current_errors:
                raise ValueError('; '.join(current_errors))
            if args.queue_job and not args.force:
                validate_queue_submission({**clip, 'prefix': args.prefix, 'source': args.source, 'tags': tags, 'tid': args.tid}, args.queue_job)
            if args.automatic_job:
                import clip_upload_registry as registry_api
                registry_api.clip_auto_publication.validate_submission_authorization(
                    {**clip, 'prefix': args.prefix, 'source': args.source, 'tags': tags, 'tid': args.tid},
                    args.automatic_job, registry_api)
            if clip.get('automaticPublicationRequired') or args.queue_job:
                state.setdefault('submission_intents', {})[intent_key(clip)] = {
                    'title': full_title, 'mediaPath': clip.get('path') or '',
                    'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                }
                save_upload_state(state_path, state)
                created_intent = True

        result = await upload_one_guarded(
            clip,
            credential,
            clip.get('prefix', args.prefix) if clip.get('parts') else args.prefix,
            clip.get('tags', tags) if clip.get('parts') else tags,
            clip.get('tid', args.tid) if clip.get('parts') else args.tid,
            clip.get('source', args.source) if clip.get('parts') else args.source,
            cookie_str,
            max(30, args.rate_limit_wait),
            max(0, args.rate_limit_retries),
            collection_section_id,
            allow_duplicate_title=args.force,
            before_submit=before_submit,
            pacing=pacing,
        )
        results.append(result)
        if result.get('status') == 'cancelled' and created_intent:
            clear_intent(state, clip)

        # An explicit server rejection is known not to have created an archive.
        # Preserve the existing account cooldown; only ambiguous submission outcomes stay held.
        if result.get('status') == 'rate_limited' and (
                result.get('errorCode') == BILIBILI_SUBMISSION_RATE_LIMIT_CODE or
                result.get('errorCode') == 'manual_pause' or
                (result.get('errorCode') == 406 and result.get('errorStage') == 'preupload')):
            clear_intent(state, clip)
            if args.queue_job:
                UploadControl(args.queue_job, clip['path']).rejected()

        # 记录到状态
        if result['status'] in ('ok', 'ok_after_406'):
            clear_intent(state, clip)
            state.setdefault('done', {})[str(clip['idx'])] = {
                'title': full_title,
                'submittedTitle': full_title,
                'onlineTitle': result.get('onlineTitle') or '',
                'submittedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                'bvid': result['bvid'],
                'aid': result.get('aid'),
                'cid': result.get('cid'),
                'source': result['status'],
                'cover': result.get('cover') or find_existing_cover(clip) or '',
                'reviewPath': args.review,
                'mediaPath': clip.get('path') or '',
                'collectionSectionId': result.get('collectionSectionId'),
                'collectionStatus': result.get('collectionStatus'),
                'collectionError': result.get('collectionError'),
                'coordinateComments': result.get('coordinateComments'),
                'subtitleStatus': result.get('subtitleStatus'),
                'subtitleTaskPath': result.get('subtitleTaskPath'),
                'subtitleError': result.get('subtitleError'),
                'subtitlePages': result.get('subtitlePages'),
            }
            state.setdefault('title_conflicts', {}).pop(str(clip['idx']), None)
            state.get('got_406', {}).pop(str(clip['idx']), None)
        elif result['status'] == 'title_conflict':
            title_conflicts.append(clip)
            record_title_conflict(
                state,
                clip,
                full_title,
                bvid=result.get('bvid') or '',
                online_title=result.get('onlineTitle') or full_title,
                reason='上传前发现同标题稿件，未确认线上媒体与本地媒体一致',
                review_path=args.review,
            )
        elif result['status'] in ('got_406', 'rate_limited'):
            state.setdefault('got_406', {})[str(clip['idx'])] = {
                'title': full_title,
                'needs_retry': True,
                'reason': result.get('error') or result['status'],
                'reviewPath': args.review,
                'mediaPath': clip.get('path') or '',
            }

        # 保存状态
        save_upload_state(state_path, state)

        if find_intent(state, clip)[1]:
            print(f"  [STOP] automatic submission outcome unknown for #{clip['idx']}; inspect the existing attempt")
            return 2

        if result['status'] == 'rate_limited':
            print("  [STOP] B站仍在限速，停止本批次，避免后续条目重复触发风控。")
            break

        # 间隔
        if i < len(to_upload) - 1:
            print(f"  等待 {args.delay}s...")
            await asyncio.sleep(args.delay)

    # === 第3步：汇总 ===
    print(f"\n=== 上传完成 ===")
    ok = sum(1 for r in results if r['status'] in ('ok', 'ok_after_406'))
    fail = sum(1 for r in results if r['status'] in ('fail', 'error', 'quality_policy_hold'))
    conflicts = len(title_conflicts)
    got_406 = sum(1 for r in results if r['status'] == 'got_406')
    rate_limited = sum(1 for r in results if r['status'] == 'rate_limited')
    no_file = sum(1 for r in results if r['status'] == 'no_file')
    print(f"成功: {ok} | 同标题冲突: {conflicts} | 失败: {fail} | 待确认406: {got_406} | 限速停止: {rate_limited} | 文件缺失: {no_file}")
    print(f"状态文件: {state_path}")

    for r in sorted(results, key=lambda x: x['idx']):
        icon = {'ok': '✅', 'ok_after_406': '✅(406确认)', 'title_conflict': '⚠️(同标题冲突)', 'fail': '❌',
                'error': '❌', 'got_406': '❓', 'rate_limited': '⏸', 'no_file': '⚠️', 'no_cover': '⚠️'}.get(r['status'], '?')
        bvid = r.get('bvid', '')
        print(f"  {icon} [{r['idx']}] {r['title']} {bvid}")

    if rate_limited:
        # EX_TEMPFAIL: callers should preserve state and retry after a cooldown.
        return 75
    return 2 if title_conflicts or fail or any(r['status'] in ('no_file', 'no_cover', 'invalid_video') for r in results) else 0


if __name__ == '__main__':
    raise SystemExit(asyncio.run(main()) or 0)
