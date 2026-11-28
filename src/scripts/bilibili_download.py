#!/usr/bin/env python
"""
B站视频下载 + 字幕下载工具（基于 yt-dlp）

用法:
  # 下载指定时间段 + 字幕
  python bilibili_download.py --url "https://www.bilibili.com/video/BVxxx/?p=2" \
    --start 01:40:20 --end 01:43:50 \
    --output "D:\\output\\clip.mp4"

  # 只下载字幕
  python bilibili_download.py --url "..." --subs-only --output "D:\\output\\clip"

  # 下载完整视频（不裁剪）
  python bilibili_download.py --url "..." --output "D:\\output\\full.mp4"

依赖:
  - yt-dlp (pip install yt-dlp)
  - 项目 config/secret.json 中的 B站 Cookie

注意事项:
  - Cookie 从 secret.json 自动提取，生成 Netscape cookies.txt
  - 720p 可正常下载，1080P 60帧需要大会员
  - 字幕下载为 SRT，包括投稿者字幕和可用的 AI 字幕
  - 下载片段用 --download-sections + --force-keyframes-at-cuts 精确裁剪
"""
import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = Path(SCRIPTS_DIR).parent.parent
SECRET_PATH = PROJECT_ROOT / 'config' / 'secret.json'
DEFAULT_QUALITY = 'bv[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4][height<=720]'
VIDEO_ID = r'(?:BV[A-Za-z0-9]{10}|av[1-9]\d{0,19})'


def extract_cookie_from_secret(cookie_path):
    """从 secret.json 提取 B站 Cookie，生成 Netscape cookies.txt"""
    with SECRET_PATH.open(encoding='utf-8-sig') as f:
        secret = json.load(f)

    cookie_str = None
    for k, v in secret.items():
        if isinstance(v, str) and 'SESSDATA' in v:
            cookie_str = v
            break
        if isinstance(v, dict):
            for k2, v2 in v.items():
                if isinstance(v2, str) and 'SESSDATA' in v2:
                    cookie_str = v2
                    break
            if cookie_str:
                break

    if not cookie_str:
        raise RuntimeError("在 secret.json 中找不到包含 SESSDATA 的 Cookie")

    lines = ['# Netscape HTTP Cookie File']
    for part in cookie_str.split(';'):
        part = part.strip()
        if '=' not in part:
            continue
        name, val = part.split('=', 1)
        lines.append(f'.bilibili.com\tTRUE\t/\tFALSE\t0\t{name.strip()}\t{val.strip()}')

    with cookie_path.open('w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    return cookie_path


class ShortLinkRedirect(HTTPRedirectHandler):
    # Only inspect the redirect Location. Do not request its target.
    def http_error_302(self, req, fp, code, msg, headers):
        target = headers.get('Location')
        fp.close()
        if not target:
            raise ValueError('B站短链接缺少跳转目标')
        return target

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def expand_short_link(url):
    response = build_opener(ShortLinkRedirect()).open(
        Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=10)
    if isinstance(response, str):
        return response
    response.close()
    raise ValueError('B站短链接没有跳转到视频')


def normalize_video_url(value, expand=expand_short_link):
    value = value.strip()
    if len(value) > 4096 or any(ord(char) < 32 for char in value):
        raise ValueError('B站链接无效')
    if re.fullmatch(VIDEO_ID, value, re.ASCII):
        return f'https://www.bilibili.com/video/{value}/'
    url = urlsplit(value)
    if url.scheme not in ('http', 'https') or url.username or url.password or url.port:
        raise ValueError('请提供B站视频链接、BV号或av号')
    if url.hostname == 'b23.tv' and re.fullmatch(r'/[A-Za-z0-9]+/?', url.path):
        url = urlsplit(expand(f'https://b23.tv{url.path}'))
    if url.scheme not in ('http', 'https') or url.netloc.lower() not in ('www.bilibili.com', 'bilibili.com', 'm.bilibili.com'):
        raise ValueError('链接未指向B站视频')
    match = re.fullmatch(rf'/video/({VIDEO_ID})/?', url.path, re.ASCII)
    if not match:
        raise ValueError('链接未指向B站视频')
    page = parse_qs(url.query, keep_blank_values=True).get('p', ['1'])
    if len(page) != 1 or not re.fullmatch(r'[1-9][0-9]{0,5}', page[0]):
        raise ValueError('B站分P编号无效')
    return f'https://www.bilibili.com/video/{match[1]}/?p={page[0]}'


def parse_srt_time(t):
    t = t.strip().replace(',', '.')
    h, m, s = t.split(':')
    return int(h) * 3600 + int(m) * 60 + float(s)


def parse_time(value):
    parts = value.replace(',', '.').split(':')
    if not re.fullmatch(r'(?:[0-9]+:){0,2}[0-9]+(?:\.[0-9]+)?', value.replace(',', '.')):
        raise ValueError('时间须为秒数、MM:SS 或 HH:MM:SS，可含小数')
    if len(parts) > 1 and any(float(part) >= 60 for part in parts[1:]):
        raise ValueError('时间戳中的分和秒须小于60')
    seconds = sum(float(part) * 60 ** index for index, part in enumerate(reversed(parts)))
    if not math.isfinite(seconds):
        raise ValueError('时间戳无效')
    return seconds


def fmt_srt_time(sec):
    seconds, ms = divmod(round(sec * 1000), 1000)
    minutes, s = divmod(seconds, 60)
    h, m = divmod(minutes, 60)
    return f'{h:02d}:{m:02d}:{s:02d},{ms:03d}'


def trim_srt(src_srt, start_sec, end_sec, out_path):
    """裁剪 SRT 并重置时间轴到 0"""
    blocks = Path(src_srt).read_text(encoding='utf-8-sig').strip().split('\n\n')
    out_blocks = []
    idx = 1
    for b in blocks:
        lines = b.strip().split('\n')
        if len(lines) < 3:
            continue
        try:
            a, b2 = lines[1].split(' --> ')
            s, e = parse_srt_time(a), parse_srt_time(b2)
        except ValueError:
            continue
        ns = max(start_sec, s) - start_sec
        ne = min(end_sec, e) - start_sec
        if not math.isfinite(ns) or not math.isfinite(ne) or round(ne * 1000) <= round(ns * 1000):
            continue
        text = '\n'.join(lines[2:])
        out_blocks.append(f'{idx}\n{fmt_srt_time(ns)} --> {fmt_srt_time(ne)}\n{text}')
        idx += 1

    with open(out_path, 'w', encoding='utf-8') as f:
        f.write('\n\n'.join(out_blocks) + ('\n' if out_blocks else ''))
    return out_path


def run_media_tool(command, timeout, cwd=None):
    result = subprocess.run(command, capture_output=True, encoding='utf-8', errors='replace',
                            timeout=timeout, cwd=cwd, stdin=subprocess.DEVNULL)
    if result.returncode:
        # Subprocess messages can contain signed CDN URLs and private paths.
        raise RuntimeError(f'{command[0]} 失败（退出码 {result.returncode}）')
    return result.stdout


def probe_duration(video, run=run_media_tool):
    output = run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                  'stream=codec_type:format=duration', '-of', 'json', str(video)], 15)
    result = json.loads(output)
    if not result.get('streams'):
        raise RuntimeError('下载文件没有可读的视频轨')
    duration = float(result['format']['duration'])
    if not math.isfinite(duration) or duration <= 0:
        raise RuntimeError('下载文件的视频时长无效')
    return duration


def extract_frame(video, seconds, output, run=run_media_tool):
    run(['ffmpeg', '-v', 'error', '-ss', str(seconds), '-i', str(video), '-map', '0:v:0',
         '-frames:v', '1', '-update', '1', '-y', str(output)], 30)
    if not output.is_file() or not output.stat().st_size:
        raise RuntimeError('抽帧失败，请检查时间点')


def burn_subtitles(video_path, srt_path, output_path=None, run=run_media_tool):
    video = Path(video_path).resolve()
    srt = Path(srt_path).resolve()
    output = Path(output_path or video.with_stem(video.stem + '_subbed')).resolve()
    # Copy to a controlled relative name so FFmpeg never interpolates a Windows path
    # or an arbitrary filename into its filter expression.
    with tempfile.TemporaryDirectory(prefix='.bili-burn-', dir=output.parent) as folder:
        directory = Path(folder)
        (directory / 'input.srt').write_bytes(srt.read_bytes())
        staged = directory / 'video.mp4'
        vf = "subtitles=input.srt:force_style='FontSize=28,FontName=Microsoft YaHei,Bold=1,Outline=2'"
        run(['ffmpeg', '-v', 'error', '-i', str(video), '-vf', vf, '-c:v', 'libx264',
             '-preset', 'fast', '-crf', '20', '-c:a', 'copy', str(staged)], 300, cwd=directory)
        staged.replace(output)
    return str(output)


def pick_subtitle(tracks):
    def priority(track):
        language = track.stem.split('.')[-1]
        if language.startswith('zh'):
            return 0
        if language.startswith('ai-zh'):
            return 1
        return 2 if not language.startswith('ai-') else 3
    return min(tracks, key=priority, default=None)


def fetch_media(url, output, *, start=None, end=None, subs_only=False, quality=DEFAULT_QUALITY,
                frame_times=(), sample_reference=False, trim=False, burn=False, authenticated=True, reference=False,
                scratch_dir=None, run=run_media_tool):
    """Download one Bilibili part and return local assets with their source times in seconds."""
    canonical = normalize_video_url(url)
    if ((start is None) != (end is None) or
            (start is not None and (not 0 <= start < end or not math.isfinite(end)))):
        raise ValueError('请提供有效的起止时间，结束时间须大于开始时间')
    if subs_only and (burn or frame_times or sample_reference):
        raise ValueError('仅下载字幕时不能抽帧或烧录')
    default_reference_span = reference and end is None and not subs_only
    if default_reference_span:
        start, end = 0.0, 15.0
    origin = start or 0.0
    if reference and end is not None and not 0.1 <= end - origin <= 15.4:
        raise ValueError('参考片段须为0.1—15.4秒')
    if any(not math.isfinite(at) or at < origin or (end is not None and at >= end) for at in frame_times):
        raise ValueError('抽帧时间须在所选的原片区间内')

    destination = Path(output).resolve()
    base = destination.with_suffix('')
    destination.parent.mkdir(parents=True, exist_ok=True)
    files = []
    with tempfile.TemporaryDirectory(prefix='.bili-download-', dir=scratch_dir or destination.parent) as folder:
        work = Path(folder)
        video = work / 'source.mp4'
        command = ['yt-dlp', '--ignore-config', '--no-playlist', '--no-progress',
                   '--write-subs', '--write-auto-subs', '--sub-langs', 'all,-danmaku',
                   '--sub-format', 'srt/best', '--convert-subs', 'srt',
                   '--output', str(work / 'source.%(ext)s')]
        if authenticated:
            command += ['--cookies', str(extract_cookie_from_secret(work / 'cookies.txt'))]
        if subs_only:
            command += ['--skip-download']
        else:
            command += ['--format', quality, '--merge-output-format', 'mp4', '--remux-video', 'mp4']
            if end is not None:
                command += ['--download-sections', f'*{origin}-{end}', '--force-keyframes-at-cuts']
        if reference:
            command += ['--socket-timeout', '5', '--retries', '0', '--fragment-retries', '0',
                        '--downloader-args', 'ffmpeg_o:-fs 52428800']
        run([*command, '--', canonical], 20 if reference else 600)

        duration = None
        if not subs_only:
            if not video.is_file():
                raise RuntimeError('视频下载未完成')
            duration = probe_duration(video, run)
            if reference and video.stat().st_size > 50 * 1024 * 1024:
                raise RuntimeError('参考视频超过50 MiB')
            if default_reference_span and duration < end:
                end = duration
            if end is not None and abs(duration - (end - origin)) > 0.25:
                raise RuntimeError('下载片段时长与所选区间不符，请检查原片时长')
            files.append((video, destination))

        tracks = sorted(track for track in work.glob('source.*.srt') if track.stat().st_size)
        subtitles = {}
        for track in tracks:
            language = track.name.removeprefix('source.').removesuffix('.srt')
            path = base.parent / f'{base.name}.{language}.srt'
            files.append((track, path))
            subtitles[language] = str(path)

        selected = pick_subtitle(tracks)
        trimmed = None
        if selected and end is not None and (trim or burn):
            trimmed = work / 'trimmed.srt'
            trim_srt(selected, origin, end, trimmed)
            if not trimmed.stat().st_size:
                trimmed = None
            elif trim:
                files.append((trimmed, base.with_name(f'{base.name}_trimmed.srt')))

        burned = None
        if burn and selected:
            burn_source = trimmed if end is not None else selected
            if burn_source:
                burned = base.with_name(f'{base.name}_subbed.mp4')
                staged = work / 'subbed.mp4'
                burn_subtitles(video, burn_source, staged, run)
                files.append((staged, burned))

        frames = []
        if sample_reference:
            frame_times = (*frame_times, *(round(origin + duration * fraction, 3) for fraction in (0.2, 0.5, 0.8)))
        for at in sorted(set(frame_times)):
            if at - origin >= duration:
                raise ValueError('抽帧时间超出视频时长')
            timestamp_ms = round(at * 1000)
            target = base.parent / f'{base.name}.frame-{timestamp_ms:09d}.png'
            staged = work / target.name
            extract_frame(video, at - origin, staged, run)
            files.append((staged, target))
            frames.append({'sourceSeconds': at, 'file': str(target)})

        for staged, path in files:
            staged.replace(path)
    return {
        'url': canonical, 'video': None if subs_only else str(destination),
        'startSeconds': origin, 'endSeconds': end if end is not None else duration, 'durationSeconds': duration,
        'subtitleStatus': 'available' if subtitles else 'not-returned', 'subtitles': subtitles,
        'trimmedSubtitle': str(base.with_name(f'{base.name}_trimmed.srt')) if trimmed and trim else None,
        'burnedVideo': str(burned) if burned else None, 'frames': frames,
    }


def download_clip(url, start=None, end=None, output=None, subs_only=False, quality=DEFAULT_QUALITY):
    """Compatibility entry point returning the output pathname."""
    output = output or os.path.join(os.getcwd(), 'bilibili_clip.mp4')
    result = fetch_media(url, output, start=parse_time(start) if start is not None else None,
                         end=parse_time(end) if end is not None else None, subs_only=subs_only, quality=quality)
    return result['video'] or output


def main():
    parser = argparse.ArgumentParser(description='B站视频、字幕和生图参考帧')
    parser.add_argument('--url', required=True, help='B站视频链接、BV号或av号')
    parser.add_argument('--start', type=parse_time, help='原片起点（秒数或时间戳）')
    parser.add_argument('--end', type=parse_time, help='原片终点（秒数或时间戳）')
    destination = parser.add_mutually_exclusive_group()
    destination.add_argument('--output', '-o', help='MP4输出路径或字幕文件名前缀')
    destination.add_argument('--workspace', help='创建录播根目录下的媒体工作区')
    parser.add_argument('--subs-only', action='store_true', help='只下载字幕')
    parser.add_argument('--quality', default=DEFAULT_QUALITY, help='yt-dlp格式选择，默认最高720p H.264/AAC')
    parser.add_argument('--burn-subs', action='store_true', help='下载后烧录字幕到视频')
    parser.add_argument('--trim-srt', action='store_true', help='另存截取区间内的SRT，时间轴从片段起点计')
    parser.add_argument('--frame-at', action='append', type=parse_time, default=[], help='按原片时间抽取PNG，可重复指定')
    parser.add_argument('--anonymous', action='store_true', help='以匿名方式读取公开视频及可用字幕')
    parser.add_argument('--reference', action='store_true', help='限制下载时长和大小，未指定区间时取前15秒')
    parser.add_argument('--sample-reference', action='store_true', help='在片段中均匀抽取三张PNG参考帧')
    args = parser.parse_args()
    try:
        output = args.output or 'bilibili_clip.mp4'
        scratch_dir = None
        if args.workspace:
            from media_workspace_retention import close_workspace, create_workspace, runtime_config
            workspace_root = Path(runtime_config()['sourceRoot']) / '_workspaces'
            workspace = create_workspace(workspace_root, args.workspace)
            output = Path(workspace['workspace']) / 'bilibili.mp4'
            scratch_dir = workspace['scratch']
        try:
            result = fetch_media(args.url, output, start=args.start, end=args.end, subs_only=args.subs_only,
                                 quality=args.quality, frame_times=args.frame_at, sample_reference=args.sample_reference, trim=args.trim_srt,
                                 burn=args.burn_subs, authenticated=not args.anonymous,
                                 reference=args.reference, scratch_dir=scratch_dir)
        finally:
            if args.workspace:
                close_workspace(workspace_root, args.workspace)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f'[ERROR] {error}\n')
    print(json.dumps(result, ensure_ascii=True, indent=2))


if __name__ == '__main__':
    main()
