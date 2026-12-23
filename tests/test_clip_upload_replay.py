import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from src.scripts import batch_upload
from src.scripts.batch_upload import append_replay
from clip_upload_replay import resolve_link

UID = 1954091502


class RoomMentionTests(unittest.TestCase):
    @patch('bilibili_upload.resolve_room_mention', return_value={'name': '小栞测试', 'uid': 123})
    def test_room_owner_and_existing_fields(self, resolve):
        room = 'https://live.bilibili.com/456'
        for original in [room, '@小栞测试，欢迎', '@小栞测试  ' + room, '@小栞测试站']:
            text, nodes = batch_upload.prepare_room_description(original, 456)
            self.assertEqual(text.count(room), 1)
            self.assertEqual(text.count('@小栞测试  '), 1)
            self.assertEqual([n['biz_id'] for n in nodes if n['type'] == 2], ['123'])
            self.assertEqual(batch_upload.prepare_room_description(text, 456), (text, nodes))
            if original.endswith('站'):
                self.assertIn(original, text)
        resolve.assert_called_with('456')

    @patch('bilibili_upload.resolve_room_mention', return_value={'name': '岁己SUI', 'uid': UID})
    def test_never_truncate_or_guess(self, resolve):
        prepare = batch_upload.prepare_room_description
        self.assertEqual(prepare('原文', None), ('原文', None))
        resolve.assert_not_called()
        full = '字' * 2000
        self.assertEqual(prepare(full, '25788785'), (full, None))
        self.assertEqual(prepare(full[:1990], '25788785')[0], full[:1990] + '\n@岁己SUI  ')
        resolve.side_effect = TimeoutError()
        self.assertEqual(prepare('原文', '456'), ('原文', None))


class ReplayTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.source = '小岁 直播《测试》2026-12-21 20:39:08'
        self.clip = dict(roomId='25788785', start='02:06:03')
        self.title = '【直播回放】测试 2026年12月21日20点场'
        self.bv = 'BV12BSwzZE2W'
        self.base = f'https://www.bilibili.com/video/{self.bv}/'
        self.row = dict(title=self.title, bvid=self.bv)
        self.rows = [self.row]
        self.account = AsyncMock()
        self.account.get_channel_videos_series.return_value = dict(page=dict(total=1), archives=self.rows)
        self.info = dict(**self.row, owner=dict(mid=UID), state=0, rights={},
                         pages=[dict(page=1, duration=7217), dict(page=2, duration=10121)])
        self.video = AsyncMock()
        self.video.get_info.return_value = self.info
        self.video.get_download_url.return_value = dict(dash=dict(video=[{}]))

    async def lookup(self, key, start, media, source, *_):
        return await resolve_link(key, start, media, source, self.account, Mock(return_value=self.video))

    async def test_shiori_series_rejects_wrong_owner_and_same_title_previous_day(self):
        self.clip['roomId'] = '26966466'
        self.assertEqual(await self.render(), '简介')
        self.account.get_channel_videos_series.assert_awaited_once_with(3050967, pn=1, ps=100)
        self.info['owner']['mid'] = 1609526545
        self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)
        self.source = self.source.replace('12-21', '12-22')
        self.assertEqual(await self.render(), '简介')

    async def render(self):
        return await append_replay('简介', self.clip, self.source, self.lookup)

    async def test_submission_metadata_keeps_reviewed_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / 'clip.mp4'
            media.touch()
            media.with_suffix('.json').write_text('{"copy":{"description":"已审核简介"}}', encoding='utf8')
            clip = dict(self.clip, idx=1, title='标题', duration='00:00:10', path=str(media),
                        description='已审核简介')
            with (patch('clip_upload_replay.user.User', return_value=self.account),
                  patch('clip_upload_registry.clip_upload_enqueue.quality_policy_errors', return_value=[]),
                  patch('clip_upload_replay.video.Video', return_value=self.video),
                  patch.object(batch_upload, 'validate_video_stream', return_value=(True, '')),
                  patch.object(batch_upload, 'find_existing_cover', return_value='cover.jpg'),
                  patch.object(batch_upload.Picture, 'from_file'),
                  patch('bilibili_upload._load_mention_cache', return_value={}),
                  patch.object(batch_upload.video_uploader, 'VideoUploader') as uploader,
                  patch.object(batch_upload.UploadProgress, 'run', return_value={'bvid': 'test'})):
                await batch_upload.upload_one(clip, object(), '', [], 21, self.source)
            payload = uploader.call_args.kwargs['meta'].__dict__()
            description = payload['desc']
            self.assertIn('已审核简介', description)
            self.assertIn('切片时间：', description)
            self.assertIn('直播回放：' + self.base, description)
            self.assertTrue(description.endswith('@岁己SUI  直播间：https://live.bilibili.com/25788785'))
            self.assertIn(dict(type=2, raw_text='岁己SUI', biz_id='1954091502'), payload['desc_v2'])
            self.assertEqual(description, ''.join('@' + n['raw_text'] + ' ' if n['type'] == 2
                                                  else n['raw_text'] for n in payload['desc_v2']))
            self.assertEqual(clip['description'], '已审核简介')

    async def test_second_page_calibration_and_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'stream.xml'
            self.clip['sourceMediaPath'] = str(path.with_suffix('.flv'))
            path.write_text('<i>' + ''.join(f'<d p="{7563+i},1">独一无二弹幕{i}</d>'
                                             for i in range(4)) + '</i>', encoding='utf8')
            messages = [SimpleNamespace(text=f'独一无二弹幕{i}', dm_time=360+i) for i in range(4)]
            self.video.get_danmakus.return_value = messages
            self.assertEqual(await self.render(), '简介\n直播回放：' + self.base + '?p=2&t=360')
            self.video.get_danmakus.assert_awaited_once_with(page_index=1, from_seg=0, to_seg=0)
            messages[0].dm_time += 60
            messages[1].dm_time += 60
            self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)
            self.video.get_danmakus.side_effect = TimeoutError()
            self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)

    async def test_boundary_and_unavailable(self):
        self.clip['start'] = '02:00:17'
        self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)
        self.video.get_download_url.assert_awaited_once_with(page_index=1)
        self.video.get_download_url.return_value = {}
        self.assertEqual(await self.render(), '简介')
        self.clip['start'] = '10:00:00'
        self.assertEqual(await self.render(), '简介')

    async def test_recorder_filename_differences_only(self):
        self.row['title'] = self.info['title'] = self.title.replace('测试', '测试*标题')
        self.source = self.source.replace('测试', '测试_标题_merged')
        self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)
        self.source = self.source.replace('测试_标题', '测试')
        self.assertEqual(await self.render(), '简介')

    async def test_owner_state_and_duplicates(self):
        for key, value in [('owner', dict(mid=1)), ('state', -1), ('is_upower_preview', True)]:
            self.video.get_info.return_value = {**self.info, key: value}
            self.assertEqual(await self.render(), '简介')
        self.video.get_info.return_value = self.info
        self.rows.append(self.row)
        self.assertEqual(await self.render(), '简介')
        self.rows.clear()
        self.assertEqual(await self.render(), '简介')
        self.video.get_download_url.assert_not_called()

    async def test_old_recording_and_no_match(self):
        fetch = self.account.get_channel_videos_series
        fetch.side_effect = [dict(page=dict(total=105), archives=[dict(title=self.title.replace('21日','22日'))]),
                             dict(page=dict(total=105), archives=[dict(title=self.title.replace('20点','21点')), self.row])]
        self.assertEqual(await self.render(), '简介\n直播回放：' + self.base)
        self.assertEqual(fetch.call_args.kwargs['pn'], 2)

    async def test_no_requests_and_timeout(self):
        lookup = AsyncMock(side_effect=TimeoutError())
        for override in [dict(roomId='1'), dict(publicationKind='social_post')]:
            self.assertEqual(await append_replay('原文', {**self.clip, **override}, self.source, lookup), '原文')
        for desc in ['直播回放：已有链接', '原文' * 1000]:
            self.assertEqual(await append_replay(desc, self.clip, self.source, lookup), desc)
        lookup.assert_not_called()
        self.assertEqual(await append_replay('原文', self.clip, self.source, lookup), '原文')
        lookup.assert_awaited_once()
