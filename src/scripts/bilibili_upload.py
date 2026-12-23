#!/usr/bin/env python
"""
B站视频上传脚本。

用法:
  python bilibili_upload.py <视频路径> --title "标题" --desc "简介" --tags "tag1,tag2,tag3" [--tid 分区] [--cover 封面路径]
"""

import argparse
import asyncio
import json
import os
import re
import sys
import subprocess
import time
from typing import Optional

project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(project_root, 'src', 'scripts'))

from config_loader import get_config, find_secrets_path
from bilibili_api import Credential, Picture, video_uploader
import requests

DEFAULT_TID = 21
AUTO_COLLECTION_LIMIT = 1000
AUTO_COLLECTION_NAME = '岁己AI自动切片'
AUTO_COLLECTION_PATTERN = re.compile(r'^岁己AI自动切片([1-9]\d*)$')
ACCOUNT_MID = 412141275
GENERIC_COLLECTION_LABELS = {'老岁片', 'AI老岁片'}
ROOM_ID_PATTERN = re.compile(r'(?:录制-|[\\/])(\d{5,})[-_]')

# @mention support in video descriptions.
#
# Bilibili only renders a clickable, blue "@昵称" when the description is
# submitted as desc_v2 segments with a type=2 node carrying the user's uid
# (biz_id). Plain text "@昵称" inside desc never linkifies, no matter the
# spacing. Proven shape (verified live on BV11axR6FEg9, 2026-11-05):
#   type-1 nodes: {"raw_text": text, "type": 1, "biz_id": ""}
#   type-2 nodes: {"raw_text": 昵称, "type": 2, "biz_id": "<uid-as-string>"}
# and the plain desc must contain "@昵称" followed by TWO spaces, because the
# server flattens a type-2 node as "@昵称 " (one space) and rejects mismatched
# descriptions with 21010 描述信息不合法.
MENTION_SEED = {
    # Verified manually (2026-11-05); consulted before any API call so the
    # first uploads after a fresh checkout never depend on network weather.
    '25788785': {'name': '岁己SUI', 'uid': 1954091502},
    '1741667419': {'name': '十六萤Izayoi', 'uid': 1149064559},
}

# Optional static overrides (room_id -> {'name', 'uid'}); wins over cache/API.
MENTION_OVERRIDES: dict = {}

MENTION_CACHE_PATH = os.path.join('data', 'runtime', 'bilibili_room_mentions.json')

# Backward-compatible name -> uid view of the seed table; used as the default
# mention map when a caller doesn't pass a resolved room mention.
MENTION_UIDS = {entry['name']: entry['uid'] for entry in MENTION_SEED.values()}


def datetime_now_iso() -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%S+08:00')


def _http_get_json(url: str, timeout: float = 6.0):
    """GET JSON with a browser UA; returns None on any failure (never raises)."""
    try:
        import urllib.request
        request = urllib.request.Request(url, headers={
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            'Referer': 'https://www.bilibili.com/',
        })
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode('utf-8'))
    except Exception as error:
        print(f'[WARN] mention resolve request failed: {error}')
        return None


def _fetch_room_mention(room_id: str) -> Optional[dict]:
    """Resolve a live room to its streamer {'name', 'uid'} via Bilibili APIs."""
    info = _http_get_json(
        f'https://api.live.bilibili.com/room/v1/Room/get_info?room_id={room_id}')
    uid = ((info or {}).get('data') or {}).get('uid')
    if not uid:
        return None
    card = _http_get_json(f'https://api.bilibili.com/x/web-interface/card?mid={uid}')
    name = (((card or {}).get('data') or {}).get('card') or {}).get('name')
    if not name:
        return None
    return {'name': str(name), 'uid': int(uid)}


def _load_mention_cache() -> dict:
    try:
        with open(MENTION_CACHE_PATH, encoding='utf-8') as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_mention_cache(cache: dict) -> None:
    try:
        os.makedirs(os.path.dirname(MENTION_CACHE_PATH), exist_ok=True)
        with open(MENTION_CACHE_PATH, 'w', encoding='utf-8') as handle:
            json.dump(cache, handle, ensure_ascii=False, indent=1)
    except Exception as error:
        print(f'[WARN] mention cache write failed: {error}')


def resolve_room_mention(room_id) -> Optional[dict]:
    """Return {'name', 'uid'} for a livestream room, or None.

    Resolution order: static overrides -> persistent cache
    (data/runtime/bilibili_room_mentions.json) -> seed table -> live API
    (result cached). Failures return None and never break the upload.
    """
    room = str(room_id or '').strip()
    if not room:
        return None
    override = MENTION_OVERRIDES.get(room)
    if override:
        return override
    cache = _load_mention_cache()
    if isinstance(cache.get(room), dict) and cache[room].get('name') and cache[room].get('uid'):
        return cache[room]
    seed = MENTION_SEED.get(room)
    if seed:
        return seed
    mention = _fetch_room_mention(room)
    if mention:
        mention['resolvedAt'] = datetime_now_iso()
        cache[room] = mention
        _save_mention_cache(cache)
    return mention


def mention_pattern(name):
    return rf'@{re.escape(name)}(?=\s|$|[，。！？、：；,!?:）】])'


def append_mention_and_room_line(desc: str, *, room_id=None, mention=None) -> str:
    """Add only missing attribution fields, preserving reviewed text."""
    room = str(room_id or '').strip()
    if mention is None and room:
        mention = resolve_room_mention(room)
    name = str((mention or {}).get('name') or '').strip()
    if not name or not room:
        return desc
    fields = []
    if not re.search(mention_pattern(name), desc):
        fields.append(f'@{name}')
    if not re.search(rf'live\.bilibili\.com/{re.escape(room)}(?!\d)', desc):
        fields.append(f'直播间：https://live.bilibili.com/{room}')
    return '\n'.join(filter(None, (desc.rstrip(), '  '.join(fields)))) if fields else desc


def normalize_mention_spaces(desc: str, mention_uids=None) -> str:
    """Ensure every @昵称 in desc is followed by exactly two spaces."""
    mention_uids = MENTION_UIDS if mention_uids is None else mention_uids
    for name in mention_uids:
        # Consume horizontal whitespace (keep newlines) so the mention is
        # always followed by exactly two spaces, matching the desc_v2 render
        # rule "@昵称 " + one leading space on the following text node.
        desc = re.sub(mention_pattern(name) + r'[^\S\n]*', lambda _: f'@{name}  ', desc)
    return desc


def build_desc_v2_mentions(desc: str, mention_uids=None):
    """Split desc into desc_v2 nodes around @昵称 mentions.

    Returns None when desc contains no known mention. Mirrors biliup's
    battle-tested creditsToDesc_v2: text nodes following a mention get a
    leading space (the render rule adds "@昵称 " with one space itself).
    """
    mention_uids = MENTION_UIDS if mention_uids is None else mention_uids
    if not mention_uids:
        return None
    names = '|'.join(re.escape(name) for name in mention_uids)
    pattern = re.compile(rf'@({names})(?=\s|$)')
    if not pattern.search(desc):
        return None
    nodes = []
    last = 0
    for match in pattern.finditer(desc):
        text = desc[last:match.start()]
        if text:
            nodes.append({'raw_text': text if not nodes else ' ' + text.lstrip(' '), 'biz_id': '', 'type': 1})
        nodes.append({'raw_text': match.group(1), 'biz_id': str(mention_uids[match.group(1)]), 'type': 2})
        last = match.end()
    tail = desc[last:]
    if tail:
        # Render flattens a type-2 node as "@昵称 " (one space); desc carries
        # two spaces after the mention, so the following node keeps exactly
        # one leading space to stay consistent (empty nodes are rejected
        # with 21010, hence the space-only node is kept).
        nodes.append({'raw_text': ' ' + tail.lstrip(' '), 'biz_id': '', 'type': 1})
    return nodes


def prepare_room_description(desc, room_id):
    """Build matching plain text and clickable SDK nodes for this room only."""
    room = str(room_id or '').strip()
    if not re.fullmatch(r'[1-9][0-9]*', room):
        return desc, None
    try:
        mention = resolve_room_mention(room)
        if not mention:
            return desc, None
        name = str(mention['name']).strip()
        uid = int(mention['uid'])
        if not name or uid <= 0:
            return desc, None
        uids = {name: uid}
        enriched = append_mention_and_room_line(desc, room_id=room, mention=mention)
        plain = normalize_mention_spaces(enriched, uids)
        if len(plain) > 2000:
            # Prefer the clickable mention when the room URL would overflow.
            plain = normalize_mention_spaces(desc if re.search(mention_pattern(name), desc)
                                             else f'{desc}\n@{name}', uids)
        if len(plain) <= 2000:
            return plain, build_desc_v2_mentions(plain, uids)
    except Exception as error:
        print(f'[WARN] 主播提及不可用 ({type(error).__name__})')
    return desc, None


class MentionVideoMeta(video_uploader.VideoMeta):
    """VideoMeta that injects a desc_v2 mention structure into the payload."""

    def __init__(self, *args, desc_v2_nodes=None, **kwargs):
        super().__init__(*args, **kwargs)
        self._desc_v2_nodes = desc_v2_nodes

    def __dict__(self) -> dict:
        payload = super().__dict__()
        if self._desc_v2_nodes:
            payload['desc_v2'] = self._desc_v2_nodes
        return payload


def hidden_subprocess_kwargs():
    """Prevent fallback ffmpeg from flashing a console on Windows."""
    if os.name == 'nt' and hasattr(subprocess, 'CREATE_NO_WINDOW'):
        return {'creationflags': subprocess.CREATE_NO_WINDOW}
    return {}


def extract_room_id(value: Optional[str]) -> Optional[str]:
    """Extract a Bilibili room id from a generated media/path string."""
    match = ROOM_ID_PATTERN.search(str(value or ''))
    return match.group(1) if match else None


def build_credential() -> Credential:
    """从 config/secret.json 构造 B 站凭证。"""
    secrets_path = find_secrets_path()
    with open(secrets_path, 'r', encoding='utf-8-sig') as f:
        secrets = json.load(f)

    cookie_str = secrets.get('bilibili', {}).get('cookie', '')
    if not cookie_str:
        print('[ERROR] 未找到 B 站 cookie')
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


def _positive_collection_id(value) -> Optional[int]:
    if value in (None, '', 0):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _routing_entry(upload_cfg: dict, key: str) -> dict:
    routing = upload_cfg.get('collectionRouting') or {}
    entry = routing.get(key) if isinstance(routing, dict) else None
    return entry if isinstance(entry, dict) else {}


def _collection_identity(value: Optional[str]) -> str:
    text = str(value or '').strip()
    match = re.match(r'^\s*【([^】]+)】', text)
    return (match.group(1) if match else text).strip()


def _is_generic_collection_label(value: Optional[str]) -> bool:
    return _collection_identity(value).casefold() in {
        label.casefold() for label in GENERIC_COLLECTION_LABELS
    }


def _is_collection_route_context(
    entry: dict,
    *,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    source_desc: Optional[str] = None,
    title: Optional[str] = None,
    prefix: Optional[str] = None,
) -> bool:
    """Match a configured non-default collection route to a source streamer."""
    source_keywords = [str(value).strip() for value in (entry.get('sourceKeywords') or [])
                       if str(value).strip()]
    if source_keywords:
        # Content routes are independent of the host. Do not use tags, which
        # may describe the streamer rather than the game in this recording.
        source_text = ' '.join(str(value or '') for value in (source_desc, title))
        return any(keyword.casefold() in source_text.casefold() for keyword in source_keywords)

    room_ids = entry.get('roomIds') or []
    normalized_room_ids = {str(value).strip() for value in room_ids}
    if str(room_id or '').strip() in normalized_room_ids:
        return True

    markers = [str(marker).strip() for marker in (entry.get('markers') or []) if str(marker).strip()]
    if not markers:
        return False

    identities = []
    if streamer_name:
        identities.append(str(streamer_name).strip())
    if prefix and not _is_generic_collection_label(prefix):
        identities.append(_collection_identity(prefix))
    if title and not _is_generic_collection_label(title):
        identities.append(_collection_identity(title))
    for identity in identities:
        if any(marker.casefold() in identity.casefold() for marker in markers):
            return True

    # A source description normally starts with the streamer name.  Restrict
    # this fallback to that leading identity so a topic mention does not move
    # an otherwise unrelated upload into the activity collection.
    source_text = str(source_desc or '').strip()
    leading = re.split(r'\s+直播|[《(（]', source_text, maxsplit=1)[0].strip()
    return bool(leading) and any(
        marker.casefold() in leading.casefold() for marker in markers
    )


def _find_collection_route(
    upload_cfg: dict,
    *,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    source_desc: Optional[str] = None,
    title: Optional[str] = None,
    prefix: Optional[str] = None,
) -> dict:
    """Return the first explicitly configured custom route that matches."""
    routing = upload_cfg.get('collectionRouting') or {}
    if not isinstance(routing, dict):
        return {}
    for key, entry in routing.items():
        if key in {'sui', 'keyword', 'other', 'default'} or not isinstance(entry, dict):
            continue
        if _is_collection_route_context(
            entry,
            streamer_name=streamer_name,
            room_id=room_id,
            source_desc=source_desc,
            title=title,
            prefix=prefix,
        ):
            return entry
    return {}


def _is_sui_context(
    *,
    upload_cfg: dict,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    source_desc: Optional[str] = None,
    title: Optional[str] = None,
    prefix: Optional[str] = None,
) -> bool:
    """Classify the source streamer without treating a topic mention as ownership."""
    sui_entry = _routing_entry(upload_cfg, 'sui')
    room_ids = sui_entry.get('roomIds') or ['25788785']
    if str(room_id or '').strip() in {str(value).strip() for value in room_ids}:
        return True

    identity = str(streamer_name or '').strip()
    if not identity and prefix and not _is_generic_collection_label(prefix):
        identity = _collection_identity(prefix)
    if not identity and title and not _is_generic_collection_label(title):
        identity = _collection_identity(title)
    if identity:
        markers = sui_entry.get('markers') or ['岁己', '小岁', 'sui']
        return any(str(marker).casefold() in identity.casefold() for marker in markers)

    # A source description normally starts with the streamer name.  Only use
    # that leading identity as a fallback, so "小栞提及岁己" stays non-Sui.
    source_text = str(source_desc or '').strip()
    leading = re.split(r'\s+直播|[《(（]', source_text, maxsplit=1)[0].strip()
    if not leading:
        return False
    markers = sui_entry.get('markers') or ['岁己', '小岁', 'sui']
    return any(str(marker).casefold() in leading.casefold() for marker in markers)


def get_collection_section_id(
    config: Optional[dict] = None,
    *,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    source_desc: Optional[str] = None,
    title: Optional[str] = None,
    prefix: Optional[str] = None,
    publication_kind: Optional[str] = None,
    media_path: Optional[str] = None,
) -> Optional[int]:
    """Resolve the upload collection section for a streamer.

    ``seasonId`` values are the season IDs shown by Bilibili.  The upload
    endpoint needs their child section IDs, configured as ``sectionId`` below.
    The legacy single ``collectionSectionId`` remains the default fallback.
    """
    config = config or get_config()
    upload_cfg = (config.get('bilibili') or {}).get('upload') or {}
    sui_entry = _routing_entry(upload_cfg, 'sui')
    other_entry = _routing_entry(upload_cfg, 'other') or _routing_entry(upload_cfg, 'default')

    route_entry = _find_collection_route(
        upload_cfg,
        streamer_name=streamer_name,
        room_id=room_id,
        source_desc=source_desc,
        title=title,
        prefix=prefix,
    )
    is_sui = _is_sui_context(
        upload_cfg=upload_cfg,
        streamer_name=streamer_name,
        room_id=room_id,
        source_desc=source_desc,
        title=title,
        prefix=prefix,
    )
    # Keyword clips belong to the topic collection regardless of source host.
    # Older manifests lack publicationKind; their dedicated output directory
    # preserves that classification without guessing from title mentions/tags.
    path_parts = str(media_path or '').replace('\\', '/').split('/')
    is_keyword = publication_kind == 'keyword_topic' or 'topic_clips' in path_parts[:-1]
    keyword_entry = _routing_entry(upload_cfg, 'keyword') if is_keyword else {}
    content_entry = route_entry if route_entry.get('sourceKeywords') else {}
    selected_entry = content_entry or keyword_entry or route_entry or (sui_entry if is_sui else other_entry)
    if selected_entry:
        section_id = _positive_collection_id(selected_entry.get('sectionId'))
    else:
        section_id = None

    if section_id is None:
        section_id = _positive_collection_id(upload_cfg.get('collectionSectionId'))
    if section_id is None:
        section_id = _positive_collection_id(upload_cfg.get('collectionSeriesId'))
    if section_id is None:
        configured = selected_entry.get('sectionId') if selected_entry else None
        if configured not in (None, ''):
            print(f'[WARN] 无效的合集 section_id: {configured}')
    return section_id


# 向后兼容别名
get_collection_series_id = get_collection_section_id


def _build_cookie_str(credential: Credential) -> str:
    """从 Credential 对象拼出 cookie 字符串。"""
    parts = []
    if getattr(credential, 'sessdata', ''):
        parts.append(f'SESSDATA={credential.sessdata}')
    if getattr(credential, 'bili_jct', ''):
        parts.append(f'bili_jct={credential.bili_jct}')
    if getattr(credential, 'buvid3', ''):
        parts.append(f'buvid3={credential.buvid3}')
    if getattr(credential, 'dedeuserid', ''):
        parts.append(f'DedeUserID={credential.dedeuserid}')
    return '; '.join(parts)


def list_collection_seasons(credential: Credential) -> list[dict]:
    """Read creator-center seasons, including their section IDs and counts."""
    headers = {'cookie': _build_cookie_str(credential),
               'referer': 'https://member.bilibili.com/platform/upload-manager',
               'user-agent': 'Mozilla/5.0'}
    seasons = []
    page = 1
    while True:
        response = requests.get('https://member.bilibili.com/x2/creative/web/seasons',
                                params={'pn': page, 'ps': 30}, headers=headers, timeout=20)
        response.raise_for_status()
        payload = response.json()
        if payload.get('code') != 0:
            raise RuntimeError(f"查询合集失败: code={payload.get('code')} message={payload.get('message', '')}")
        data = payload.get('data') or {}
        items = data.get('seasons')
        total = data.get('total')
        if not isinstance(items, list) or not isinstance(total, int) or total < 0:
            raise RuntimeError('合集列表缺少有效的 seasons/total')
        seasons.extend(items)
        if len(seasons) >= total:
            return seasons
        if not items:
            raise RuntimeError('合集列表分页提前结束')
        page += 1


def create_collection_season(title: str, description: str, cover: str, credential: Credential) -> int:
    csrf = getattr(credential, 'bili_jct', '')
    response = requests.post('https://member.bilibili.com/x2/creative/web/season/add',
                             data={'title': title, 'desc': description, 'cover': cover,
                                   'season_price': 0, 'csrf': csrf},
                             headers={'cookie': _build_cookie_str(credential),
                                      'referer': 'https://member.bilibili.com/platform/upload-manager',
                                      'user-agent': 'Mozilla/5.0'}, timeout=20)
    response.raise_for_status()
    payload = response.json()
    result = payload.get('data')
    season_id = _positive_collection_id(
        (result.get('id') or (result.get('season') or {}).get('id')) if isinstance(result, dict) else result
    )
    if payload.get('code') != 0 or not season_id:
        raise RuntimeError(f"创建合集失败: code={payload.get('code')} message={payload.get('message', '')}")
    return season_id


def _auto_collection_entries(seasons: list[dict]) -> dict[int, tuple[dict, int, int]]:
    entries = {}
    for item in seasons:
        season = item.get('season') or item
        match = AUTO_COLLECTION_PATTERN.fullmatch(str(season.get('title') or ''))
        if not match:
            continue
        section_data = item.get('sections') or {}
        sections = section_data.get('sections') if isinstance(section_data, dict) else section_data
        sections = sections or []
        if not isinstance(sections, list) or not sections or any(not isinstance(section, dict) for section in sections):
            raise RuntimeError(f"合集 {season.get('title')} 的小节结构异常")
        section_ids = [_positive_collection_id(section.get('id')) for section in sections]
        if any(value is None for value in section_ids):
            raise RuntimeError(f"合集 {season.get('title')} 的小节 ID 不可用")
        count = season.get('epCount')
        if not isinstance(count, int) or count < 0:
            counts = [section.get('epCount') for section in sections]
            if any(not isinstance(value, int) or value < 0 for value in counts):
                raise RuntimeError(f"合集 {season.get('title')} 的视频数量不可用")
            count = sum(counts)
        number = int(match.group(1))
        if number in entries:
            raise RuntimeError(f"合集 {season.get('title')} 重名")
        entries[number] = (season, section_ids[0], count)
    return entries


def resolve_auto_collection_section(section_id: int, credential: Credential, *, enabled: bool = False) -> int:
    """Advance only the numbered Sui auto-clip series, reusing existing volumes."""
    if not enabled:
        return section_id
    entries = _auto_collection_entries(list_collection_seasons(credential))
    if section_id not in {entry[1] for entry in entries.values()}:
        raise RuntimeError(f'配置的自动切片 section_id={section_id} 未出现在合集列表中')
    number = next(number for number, entry in entries.items() if entry[1] == section_id)
    while number in entries and entries[number][2] >= AUTO_COLLECTION_LIMIT:
        number += 1
    if number in entries:
        return entries[number][1]

    previous = entries[number - 1][0]
    cover = previous.get('cover')
    if not isinstance(cover, str) or not cover.startswith(('https://', 'http://')):
        raise RuntimeError(f"合集 {previous.get('title')} 没有可复用的封面")
    title = f'{AUTO_COLLECTION_NAME}{number}'
    try:
        new_id = create_collection_season(title, str(previous.get('desc') or ''), cover, credential)
    except requests.RequestException:
        # A timed-out write may still have succeeded. Do not blindly create twice.
        existing = _auto_collection_entries(list_collection_seasons(credential)).get(number)
        if existing:
            return existing[1]
        raise
    for attempt in range(3):
        if attempt:
            time.sleep(2)
        created = _auto_collection_entries(list_collection_seasons(credential)).get(number)
        if created and _positive_collection_id(created[0].get('id')) == new_id:
            print(f'[INFO] 已创建合集 {title}: season_id={new_id}, section_id={created[1]}')
            return created[1]
    raise RuntimeError(f'合集 {title} 已创建 season_id={new_id}，但尚未查询到小节 ID')


def collection_episode_title(archive_title: str) -> str:
    """Activity collections display names/dates while archives keep their column prefix."""
    for prefix in ('【岁己歌切】', '【岁己同步视听】'):
        if archive_title.startswith(prefix):
            return archive_title[len(prefix):].strip()
    return archive_title


def add_episode_to_section(
    section_id: int,
    aid: int,
    cid: int,
    title: str,
    credential: Credential,
) -> dict:
    """通过创作中心接口把视频作为 episode 加入合集 section。

    接口: POST /x2/creative/web/season/section/episodes/add
    """
    csrf = getattr(credential, 'bili_jct', '')
    url = 'https://member.bilibili.com/x2/creative/web/season/section/episodes/add'
    params = {'t': str(int(time.time() * 1000)), 'csrf': csrf}
    payload = {
        'sectionId': int(section_id),
        'episodes': [{'title': title, 'cid': int(cid), 'aid': int(aid)}],
    }
    headers = {
        'accept': 'application/json, text/plain, */*',
        'content-type': 'application/json',
        'origin': 'https://member.bilibili.com',
        'referer': 'https://member.bilibili.com/platform/upload/video/frame?type=edit',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0',
        'cookie': _build_cookie_str(credential),
    }
    resp = requests.post(url, params=params, json=payload, headers=headers, timeout=20)
    return resp.json()


def delete_episode_from_section(ep_id: int, credential: Credential) -> dict:
    """Remove an episode from its current collection section."""
    csrf = getattr(credential, 'bili_jct', '')
    url = 'https://member.bilibili.com/x2/creative/web/season/section/episode/del'
    params = {'t': str(int(time.time() * 1000)), 'csrf': csrf}
    headers = {
        'accept': 'application/json, text/plain, */*',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'origin': 'https://member.bilibili.com',
        'referer': 'https://member.bilibili.com/platform/upload-manager',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0 Safari/537.36',
        'cookie': _build_cookie_str(credential),
    }
    resp = requests.post(
        url,
        params=params,
        data={'id': int(ep_id), 'csrf': csrf},
        headers=headers,
        timeout=20,
    )
    return resp.json()


def move_episode_to_section(ep_id: int, section_id: int, credential: Credential) -> dict:
    """Move an episode between sections of the same collection season."""
    csrf = getattr(credential, 'bili_jct', '')
    url = 'https://member.bilibili.com/x2/creative/web/season/section/episode/move'
    params = {'t': str(int(time.time() * 1000)), 'csrf': csrf}
    payload = {'sectionId': int(section_id), 'epId': int(ep_id)}
    headers = {
        'accept': 'application/json, text/plain, */*',
        'content-type': 'application/json;charset=UTF-8',
        'origin': 'https://member.bilibili.com',
        'referer': 'https://member.bilibili.com/platform/upload-manager',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0 Safari/537.36',
        'cookie': _build_cookie_str(credential),
    }
    resp = requests.post(url, params=params, json=payload, headers=headers, timeout=20)
    return resp.json()


async def attach_video_to_collection(
    upload_result,
    credential: Credential,
    collection_section_id: Optional[int] = None,
    config: Optional[dict] = None,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    source_desc: Optional[str] = None,
    prefix: Optional[str] = None,
):
    """把已上传的视频加入合集（创作中心 episodes/add 接口）。"""
    if not isinstance(upload_result, dict):
        return None

    section_id = collection_section_id if collection_section_id is not None else get_collection_section_id(
        config,
        streamer_name=streamer_name,
        room_id=room_id,
        source_desc=source_desc,
        title=(upload_result or {}).get('title') if isinstance(upload_result, dict) else None,
        prefix=prefix,
    )
    if not section_id:
        return None

    upload_cfg = ((config or get_config()).get('bilibili') or {}).get('upload') or {}
    auto_cfg = upload_cfg.get('autoCollectionRollover') or {}
    auto_enabled = bool(auto_cfg.get('enabled')) and int(section_id) == _positive_collection_id(auto_cfg.get('sectionId'))

    aid = upload_result.get('aid')
    cid = upload_result.get('cid')
    bvid = upload_result.get('bvid')
    title = upload_result.get('title') or upload_result.get('video_title') or ''

    # 如果缺少 aid 或 cid，用 bvid 查 view API 补全
    if (aid in (None, '') or cid in (None, '')) and bvid:
        try:
            print(f'[INFO] 补全 aid/cid: 查询 {bvid} ...')
            view_url = f'https://api.bilibili.com/x/web-interface/view?bvid={bvid}'
            cookie_str = _build_cookie_str(credential)
            view_headers = {
                'accept': 'application/json, text/plain, */*',
                'cookie': cookie_str,
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0',
            }
            view_resp = requests.get(view_url, headers=view_headers, timeout=15)
            view_data = view_resp.json()
            if view_data.get('code') == 0:
                info = view_data['data']
                if aid in (None, ''):
                    aid = info.get('aid')
                    upload_result['aid'] = aid
                if cid in (None, ''):
                    cid = info.get('cid')
                    upload_result['cid'] = cid
                if not title:
                    title = info.get('title', '')
                print(f'[INFO] 补全成功: aid={aid}, cid={cid}')
            else:
                print(f'[WARN] 查询失败: {view_data}')
        except Exception as e:
            print(f'[WARN] 补全 aid/cid 异常: {e}')

    title = collection_episode_title(title)

    if aid in (None, ''):
        print(f'[WARN] 已上传但没有 aid，跳过合集关联 section_id={section_id}')
        upload_result['collectionSectionId'] = int(section_id)
        upload_result['collectionStatus'] = 'skipped_no_aid'
        return None

    if cid in (None, ''):
        print(f'[WARN] 已上传但没有 cid，跳过合集关联 section_id={section_id}')
        upload_result['collectionSectionId'] = int(section_id)
        upload_result['collectionStatus'] = 'skipped_no_cid'
        return None

    try:
        section_id = resolve_auto_collection_section(int(section_id), credential, enabled=auto_enabled)
        data = add_episode_to_section(int(section_id), int(aid), int(cid), title, credential)
        if data.get('code') == 0:
            upload_result['collectionSectionId'] = int(section_id)
            upload_result['collectionStatus'] = 'ok'
            print(f'[INFO] 已加入合集 section_id={section_id}, aid={aid}, cid={cid}')
        else:
            # Another uploader may have filled the last slot since the list read.
            message = str(data.get('message') or '').casefold()
            if data.get('code') == 20091 or any(marker in message for marker in
                    ('上限', '已满', '数量限制', '单集太多', '1000', 'full', 'limit')):
                next_section = resolve_auto_collection_section(int(section_id), credential, enabled=auto_enabled)
                if next_section != section_id:
                    section_id = next_section
                    data = add_episode_to_section(int(section_id), int(aid), int(cid), title, credential)
                    if data.get('code') == 0:
                        upload_result['collectionSectionId'] = int(section_id)
                        upload_result['collectionStatus'] = 'ok'
                        print(f'[INFO] 已加入合集 section_id={section_id}, aid={aid}, cid={cid}')
                        return upload_result
            upload_result['collectionSectionId'] = int(section_id)
            upload_result['collectionStatus'] = 'failed'
            upload_result['collectionError'] = f"code={data.get('code')}, message={data.get('message', '')}"
            upload_result['collectionApiResponse'] = data
            print(f'[WARN] 加入合集失败 section_id={section_id}: code={data.get("code")}, message={data.get("message", "")}')
    except Exception as e:
        upload_result['collectionSectionId'] = int(section_id)
        upload_result['collectionStatus'] = 'failed'
        upload_result['collectionError'] = str(e)[:200]
        print(f'[WARN] 加入合集异常 section_id={section_id}, aid={aid}: {e}')

    return upload_result


async def upload_video(
    video_path: str,
    title: str,
    desc: str,
    tags: list,
    tid: int = DEFAULT_TID,
    cover_path: str = None,
    dynamic: str = None,
    credential: Credential = None,
    collection_section_id: Optional[int] = None,
    source_desc: Optional[str] = None,
    streamer_name: Optional[str] = None,
    room_id: Optional[str] = None,
    pacing=None,
    queue_job=None,
):
    """上传视频到 B 站。"""
    if not os.path.exists(video_path):
        print(f'[ERROR] 视频文件不存在: {video_path}')
        return None

    room_id = room_id or extract_room_id(video_path)

    file_size = os.path.getsize(video_path) / (1024 * 1024)
    print(f'[INFO] 视频文件: {video_path} ({file_size:.1f}MB)')
    print(f'[INFO] 标题: {title}')
    print(f'[INFO] 分区: {tid}')
    print(f"[INFO] 标签: {', '.join(tags)}")

    desc, desc_v2_nodes = prepare_room_description(desc, room_id)
    if not room_id:
        # Standalone CLI users may supply a known @name without a room.
        desc = normalize_mention_spaces(desc)
        desc_v2_nodes = build_desc_v2_mentions(desc)
    if desc_v2_nodes:
        print(f'[INFO] 简介 @ 提及: {len([n for n in desc_v2_nodes if n["type"] == 2])} 个已转 desc_v2')

    page = video_uploader.VideoUploaderPage(
        path=video_path,
        title=title,
        description=desc,
    )

    cover = None
    tmp_cover = os.path.join(os.path.dirname(video_path), '_tmp_cover.jpg')
    try:
        if cover_path and os.path.exists(cover_path):
            cover = Picture.from_file(cover_path)
            print(f'[INFO] 封面: {cover_path}')
        else:
            subprocess.run(
                [
                    'ffmpeg',
                    '-i',
                    video_path,
                    '-vframes',
                    '1',
                    '-q:v',
                    '2',
                    tmp_cover,
                    '-y',
                    '-loglevel',
                    'error',
                ],
                check=True,
                timeout=30,
                **hidden_subprocess_kwargs(),
            )
            cover = Picture.from_file(tmp_cover)
            print('[INFO] 封面: 从视频截取第一帧')
    except Exception as e:
        print(f'[WARN] 截取封面失败: {e}')
        if os.path.exists(tmp_cover):
            try:
                cover = Picture.from_file(tmp_cover)
            except Exception:
                cover = None

    if cover is None:
        print('[ERROR] 无法创建封面')
        return None

    meta_kwargs = dict(
        tid=tid,
        title=title,
        desc=desc,
        cover=cover,
        tags=tags,
        original=False,
        source='直播切片',
        dynamic=dynamic,
    )
    meta = (MentionVideoMeta(desc_v2_nodes=desc_v2_nodes, **meta_kwargs)
            if desc_v2_nodes else video_uploader.VideoMeta(**meta_kwargs))

    from clip_upload_pacing import paced_uploader_type, PreuploadRateLimited, UploadPaused, http_status
    uploader_type = (paced_uploader_type(video_uploader.VideoUploader, pacing, [page])
                     if pacing else video_uploader.VideoUploader)
    from clip_upload_cancel import UploadControl, UploadCancelled
    control = UploadControl(queue_job, video_path) if queue_job else None
    if control:
        uploader_type = control.uploader_type(uploader_type)
    uploader = uploader_type(
        pages=[page],
        meta=meta,
        credential=credential,
        line=video_uploader.Lines.BDA2,
    )

    print('[INFO] 开始上传...')
    from clip_upload_progress import UploadProgress
    progress = UploadProgress([page], video_path, event_sink=(
        lambda name, index: pacing.record('submit_start' if name == 'PRE_SUBMIT' else 'part_complete',
                                          'submit' if name == 'PRE_SUBMIT' else 'page', part_index=index)
    ) if pacing else None)
    try:
        result = await control.run(uploader, progress) if control else await progress.run(uploader)
    except UploadCancelled as error:
        print(str(error), flush=True)
        return None
    except Exception as error:
        if pacing and not isinstance(error, (PreuploadRateLimited, UploadPaused)):
            pacing.record('upload_failed', progress.failure_stage or 'unknown', http_status(error))
            if http_status(error) == 406:
                print('[RATE_LIMIT_406] submission outcome requires reconciliation; account cooldown 600s')
        raise
    if result:
        if pacing:
            pacing.record('archive_complete', 'submit', 200)
        if collection_section_id is None:
            collection_section_id = get_collection_section_id(
                streamer_name=streamer_name,
                room_id=room_id,
                source_desc=source_desc,
                title=title,
                media_path=video_path,
            )
        await attach_video_to_collection(
            result,
            credential,
            collection_section_id=collection_section_id,
        )
        print('\n✅ 投稿成功!')
        if isinstance(result, dict):
            print(f"  bvid: {result.get('bvid', 'N/A')}")
            print(f"  aid: {result.get('aid', 'N/A')}")
            if result.get('collectionSectionId'):
                print(
                    f"  合集: {result.get('collectionSectionId')} "
                    f"({result.get('collectionStatus', 'unknown')})"
                )
            if result.get('bvid'):
                print(f"  链接: https://www.bilibili.com/video/{result['bvid']}")
        return result

    print('\n❌ 投稿失败')
    return None


def main():
    parser = argparse.ArgumentParser(description='B站视频投稿')
    parser.add_argument('video', help='视频文件路径')
    parser.add_argument('--title', required=True, help='视频标题')
    parser.add_argument('--desc', default='', help='视频简介')
    parser.add_argument('--tags', default='虚拟主播,直播切片', help='标签(逗号分隔)')
    parser.add_argument('--tid', type=int, default=DEFAULT_TID, help='分区ID(默认21=日常)')
    parser.add_argument('--cover', default=None, help='封面图片路径')
    parser.add_argument('--dynamic', default=None, help='动态文案')
    parser.add_argument('--source-desc', default=None, help='来源描述，会自动拼到简介末尾')
    parser.add_argument('--streamer-name', default=None, help='主播名，用于合集路由')
    parser.add_argument('--room-id', default=None, help='直播间号，用于合集路由')
    parser.add_argument('--collection-series-id', type=int, default=None, help='投稿后自动加入的合集 section_id（兼容旧参数名）')
    parser.add_argument('--queue-job', default=None, help='Queue job for cooperative cancellation')

    args = parser.parse_args()
    tags = [t.strip() for t in args.tags.split(',') if t.strip()]
    credential = build_credential()
    print('[INFO] 凭证已创建')

    final_desc = args.desc
    if args.source_desc:
        final_desc = final_desc.rstrip() + '\n\n来源：' + args.source_desc

    collection_section_id = args.collection_series_id
    room_id = args.room_id or extract_room_id(args.video)
    if collection_section_id is None:
        collection_section_id = get_collection_section_id(
            streamer_name=args.streamer_name,
            room_id=room_id,
            source_desc=args.source_desc,
            title=args.title,
            media_path=args.video,
        )

    from clip_upload_pacing import UploadPacing
    pacing = UploadPacing(credential.dedeuserid)
    result = asyncio.run(
        upload_video(
            video_path=args.video,
            title=args.title,
            desc=final_desc,
            tags=tags,
            tid=args.tid,
            cover_path=args.cover,
            dynamic=args.dynamic,
            credential=credential,
            collection_section_id=collection_section_id,
            source_desc=args.source_desc,
            streamer_name=args.streamer_name,
            room_id=room_id,
            pacing=pacing,
            queue_job=args.queue_job,
        )
    )

    sys.exit(0 if result else 1)


if __name__ == '__main__':
    main()
