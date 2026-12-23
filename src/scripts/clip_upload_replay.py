"""Optional public replay attribution for livestream clip submissions."""
import asyncio
import re
import statistics
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

from bilibili_api import user, video

# Room -> (verified uploader UID, official replay series ID).
REPLAY_SOURCES = {
    '25788785': (1954091502, 2609053),  # 岁己SUI
    '26966466': (1609526545, 3050967),  # 栞栞Shiori
}
PAGE_SIZE = 100


def normalized_title(title):
    # Recorder filenames substitute Windows-reserved characters.
    return re.sub(r'[<>:"/\\|?*]', '_', title.strip())


def session_key(title):
    match = re.fullmatch(r'【直播回放】(.+?)\s*(\d{4}年\d+月\d+日\d+点)场', title)
    if match:
        return datetime.strptime(match[2], '%Y年%m月%d日%H点'), normalized_title(match[1])


async def find_replay(key, series, fetch):
    # Newest first. Search older recordings without walking every page.
    low, high = 1, None
    matches = []
    while high is None or low <= high:
        page = 1 if high is None else (low + high) // 2
        data = await fetch(series, pn=page, ps=PAGE_SIZE)
        if high is None:
            high = (data['page']['total'] + PAGE_SIZE - 1) // PAGE_SIZE
        rows = [(session_key(a['title']), a) for a in data['archives']]
        hours = [k[0] for k, _ in rows if k]
        if not hours:
            return None
        if key[0] > max(hours):
            high = page - 1
        elif key[0] < min(hours):
            low = page + 1
        else:
            # A repeated session hour at a page boundary is ambiguous.
            if (page > 1 and key[0] == hours[0]) or (
                    page * PAGE_SIZE < data['page']['total'] and key[0] == hours[-1]):
                return None
            matches = [a['bvid'] for k, a in rows if k == key]
            break
    return matches[0] if len(matches) == 1 else None


def locate(pages, seconds):
    for index, part in enumerate(pages):
        duration = part['duration']
        if duration <= 0 or part['page'] != index + 1:
            return None
        if 0 <= seconds < duration:
            return index, seconds
        seconds -= duration


def local_comments(media):
    path = Path(media).with_suffix('.xml')
    if not path.is_file() or path.stat().st_size > 64 * 1024 * 1024:
        return {}
    unique = {}
    for _, node in ET.iterparse(path):
        if node.tag == 'd':
            text = (node.text or '').strip()
            if len(text) >= 6:
                unique[text] = None if text in unique else float(node.attrib['p'].split(',')[0])
        node.clear()
    return unique


def calibrated_time(comments, messages, start, approximate):
    # Match independent phrases near the cut. Ignore repeated chat and outliers.
    offsets = {}
    for message in messages:
        text = message.text.strip()
        local = comments.get(text)
        if local is None or abs(local - start) > 240:
            continue
        delta = message.dm_time - local
        if abs(start + delta - approximate) <= 120:
            offsets[text] = delta if text not in offsets else None
    values = [v for v in offsets.values() if v is not None]
    if len(values) < 3:
        return None
    center = statistics.median(values)
    agreeing = [v for v in values if abs(v - center) <= 2]
    if len(agreeing) < max(3, len(values) * 0.75):
        return None
    target = start + statistics.median(agreeing)
    return int(target) if target >= 0 else None


async def resolve_link(key, start, media, source, account, make_video):
    uid, series = source
    bvid = await find_replay(key, series, account.get_channel_videos_series)
    if not bvid or not re.fullmatch(r'BV[a-zA-Z0-9]{10}', bvid):
        return None
    replay = make_video(bvid=bvid)
    info = await replay.get_info()
    if (info['owner']['mid'] != uid or info['state'] != 0 or info['bvid'] != bvid
            or session_key(info['title']) != key or info.get('is_upower_exclusive')
            or info.get('is_upower_preview') or info['rights'].get('pay')):
        return None
    pages = info['pages']
    position = locate(pages, start)
    if not position:
        return None
    index, approximate = position
    play = await replay.get_download_url(page_index=index)
    if not ((play.get('dash') or {}).get('video') or play.get('durl')):
        return None
    base = f'https://www.bilibili.com/video/{bvid}/'
    if not media:
        return base
    try:
        comments = await asyncio.to_thread(local_comments, media)
        if comments:
            segment = int(approximate // 360)
            messages = await asyncio.wait_for(replay.get_danmakus(
                page_index=index, from_seg=segment, to_seg=segment), 3)
            seconds = calibrated_time(comments, messages, start, approximate)
            if seconds is not None and seconds < pages[index]['duration']:
                return f'{base}?p={index + 1}&t={seconds}'
    except Exception as error:
        print(f'[replay] 弹幕校准不可用 ({type(error).__name__})')
    return base


async def append_replay(desc, clip, source, lookup=resolve_link):
    replay_source = REPLAY_SOURCES.get(str(clip.get('roomId')))
    if (not replay_source or clip.get('publicationKind') == 'social_post'
            or clip.get('socialReviewRequired') or '直播回放：' in desc
            or 'bilibili.com/video/' in desc or len(desc) >= 2000):
        return desc
    match = re.fullmatch(r'.+?直播《(.+)》\s*(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)', source or '')
    if not match:
        return desc
    try:
        title = normalized_title(match[1].removesuffix('_merged'))
        key = datetime.fromisoformat(match[2]).replace(minute=0, second=0), title
        hours, minutes, seconds = map(int, clip['start'].split(':'))
        start = hours * 3600 + minutes * 60 + seconds
        link = await asyncio.wait_for(lookup(key, start, clip.get('sourceMediaPath'), replay_source,
                                             user.User(replay_source[0]), video.Video), 10)
        if link and len(desc) + len('\n直播回放：') + len(link) <= 2000:
            print(f'[replay] {link}')
            return f'{desc}\n直播回放：{link}'.lstrip('\n')
    except Exception as error:
        print(f'[replay] 未添加回放 ({type(error).__name__})')
    return desc
