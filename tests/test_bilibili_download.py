import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'scripts'))
from bilibili_download import fetch_media, fmt_srt_time, normalize_video_url


class BilibiliDownloadTests(unittest.TestCase):
    def test_short_links_keep_only_video_identity_and_part(self):
        def expand(url):
            self.assertEqual(url, 'https://b23.tv/Share')
            return 'http://www.bilibili.com/video/BV1wpsb67Epm/?p=2&share_session_id=private'

        self.assertEqual(normalize_video_url('https://b23.tv/Share?tracking=1', expand),
                         'https://www.bilibili.com/video/BV1wpsb67Epm/?p=2')
        with self.assertRaises(ValueError):
            normalize_video_url('https://b23.tv/Share', lambda _: 'https://example.org/video/BV1wpsb67Epm/')

    def test_platform_srt_and_reference_frames_keep_distinct_timebases(self):
        commands = []

        def run(args, _timeout):
            commands.append(args)
            if args[0] == 'yt-dlp':
                template = args[args.index('--output') + 1]
                Path(template.replace('%(ext)s', 'mp4')).write_bytes(b'media')
                Path(template.replace('%(ext)s', 'zh-CN.srt')).write_text(
                    '1\n00:00:09,000 --> 00:00:14,000\nCaption\n\n'
                    '2\n00:00:13,000 --> 00:00:14,000\nOutside\n', encoding='utf-8')
            elif args[0] == 'ffprobe':
                return json.dumps({'streams': [{'codec_type': 'video'}], 'format': {'duration': '3'}})
            else:
                Path(args[-1]).write_bytes(b'frame')

        with tempfile.TemporaryDirectory() as directory:
            result = fetch_media('BV1wpsb67Epm', Path(directory) / 'reference.mp4',
                                 start=10, end=13, trim=True, frame_times=(11.25,), authenticated=False, run=run)
            self.assertEqual(result['subtitleStatus'], 'available')
            self.assertIn('00:00:09,000', Path(result['subtitles']['zh-CN']).read_text(encoding='utf-8'))
            self.assertEqual(Path(result['trimmedSubtitle']).read_text(encoding='utf-8'),
                             '1\n00:00:00,000 --> 00:00:03,000\nCaption\n')
            self.assertEqual(result['frames'][0]['sourceSeconds'], 11.25)
            self.assertEqual(commands[-1][commands[-1].index('-ss') + 1], '1.25')
            self.assertEqual(fmt_srt_time(59.9996), '00:01:00,000')

    def test_missing_platform_subtitles_yield_no_fake_track(self):
        with tempfile.TemporaryDirectory() as directory:
            result = fetch_media('BV1wpsb67Epm', Path(directory) / 'reference', subs_only=True,
                                 authenticated=False, run=lambda *_: None)
            self.assertEqual(result['subtitleStatus'], 'not-returned')
            self.assertEqual(list(Path(directory).iterdir()), [])
