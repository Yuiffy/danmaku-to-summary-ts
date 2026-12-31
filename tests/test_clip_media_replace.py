"""Existing media replacement preserves privacy and human copy/settings."""
import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from src.scripts.clip_media_replace import (edit_payload, unchanged_archive, record_replacement,
    validate_replacement_revision, previous_uploaded_metadata, validate_replacement_review)


class SubtitleReplacementRevisionTests(unittest.TestCase):
    def test_confirmed_speaker_revision_updates_admin_subtitles(self):
        from src.scripts.clip_media_replace import sync_speaker_subtitles
        row = dict(candidateSrtPath='old.srt', candidateSrtSha256='original')
        sync_speaker_subtitles(row, dict(output=dict(srtPath='new.srt'),
                                         ownStreamHumanReview=dict(digests=dict(subtitles='new'))))
        self.assertEqual(row, dict(candidateSrtPath='new.srt', candidateSrtSha256='new'))

    def test_speaker_revision_binds_timing_archive_and_clean_dialogue(self):
        from src.scripts.clip_media_replace import validate_speaker_revision
        from src.scripts.clip_qa import _file_digest, validate_visible_subtitles
        with tempfile.TemporaryDirectory() as root, patch('src.scripts.clip_media_replace.validate_replacement_review') as review:
            path, srt, new, video = [Path(root) / name for name in ('old.json', 'old.srt', 'new.srt', 'old.mp4')]
            video.write_bytes(b'video')
            timing = '1\n00:00:00,000 --> 00:00:01,000\n'
            srt.write_text(timing + '[UNKNOWN 0.\n67] 你好', encoding='utf8')
            new.write_text(timing + '[音乐] 你好', encoding='utf8')
            old = dict(mode='own_stream_fun_review', ownStreamHumanReview=dict(clipId=7),
                       output=dict(mediaPath=str(video), srtPath=str(srt), coverPath='a.jpg'))
            path.write_text(json.dumps(old), encoding='utf8')
            updated = {**old, 'output': dict(old['output'], srtPath=str(new), mediaPath='new.mp4', burnedSubtitles=True),
                       'speakerPresentationRevision': dict(version=1, clipId=7, bvid='BV7', speakers=['犬绒'],
                           previousMetadataSha256=_file_digest(path), previousMediaSha256=_file_digest(video),
                           previousSubtitleSha256=_file_digest(srt))}
            validate_speaker_revision(path, updated, 7, 'BV7')
            self.assertEqual(review.call_count, 2)
            with self.assertRaises(ValueError):
                validate_speaker_revision(path, updated, 7, 'BV8')
            with self.assertRaises(ValueError):
                validate_visible_subtitles({'parts': [old['output']]})
            new.write_text(timing.replace('01,000', '02,000') + '你好', encoding='utf8')
            with self.assertRaises(ValueError):
                validate_speaker_revision(path, updated, 7, 'BV7')

    def test_published_history_ignores_pending_rebuilds_that_retain_the_old_media_path(self):
        with tempfile.TemporaryDirectory() as temporary:
            history = Path(temporary) / 'subtitle_revisions/7/history'
            history.mkdir(parents=True)
            published = {'uploadId': 7, 'window': {'start': 60, 'end': 100},
                         'output': {'mediaPath': 'old.mp4'}, 'rebuildRequired': False}
            draft = {**published, 'window': {'start': 10, 'end': 100}, 'rebuildRequired': True}
            files = []
            for metadata in (draft, published):
                raw = json.dumps(metadata).encode()
                file = history / (hashlib.sha256(raw).hexdigest() + '.json')
                file.write_bytes(raw)
                files.append(file)
            clip = {'id': 7, 'uploadState': {'mediaPath': 'old.mp4'}}
            with patch.object(Path, 'glob', return_value=iter(files)):
                self.assertEqual(previous_uploaded_metadata(clip, Path(temporary) / 'metadata.json'), published)
            files[1].unlink()
            self.assertIsNone(previous_uploaded_metadata(clip, Path(temporary) / 'metadata.json'))

    def test_window_replacement_requires_published_history_unchanged_source_and_rendered_current_srt(self):
        with tempfile.TemporaryDirectory() as temporary:
            file = Path(temporary) / 'clip.srt'; file.write_bytes(b'earlier complete story')
            digest = hashlib.sha256(file.read_bytes()).hexdigest()
            snapshot = {'mediaPath': 'source.flv', 'srtSha256': 'source-srt'}
            metadata = {'uploadId': 7, 'window': {'start': 10, 'end': 90},
                'output': {'srtPath': str(file), 'mediaPath': 'new.mp4'},
                'ownStreamHumanReview': {'acceptanceMode': 'feedback', 'clipId': 7},
                'renderedSubtitles': {'clipId': 7, 'revision': 0, 'renderedRevision': 0, 'edits': [],
                    'sha256': digest, 'renderedSha256': digest, 'path': str(file),
                    'sourceSnapshot': snapshot, 'sourceSha256': 'source', 'window': {'start': 10, 'end': 90}}}
            previous = {'uploadId': 7, 'window': {'start': 60, 'end': 100}, 'output': {'mediaPath': 'old.mp4'},
                'renderedSubtitles': {'sourceSnapshot': snapshot, 'sourceSha256': 'source'}}
            validate_replacement_revision(metadata, 7, previous)
            for change in (None, {**previous, 'uploadId': 8}, {**previous, 'window': metadata['window']},
                           {**previous, 'renderedSubtitles': {'sourceSnapshot': snapshot, 'sourceSha256': 'changed'}}):
                with self.assertRaises(ValueError):
                    validate_replacement_revision(metadata, 7, change)
            history = Path(temporary) / 'subtitle_revisions/7/history'; history.mkdir(parents=True)
            raw = json.dumps(previous).encode()
            saved = history / (hashlib.sha256(raw).hexdigest() + '.json'); saved.write_bytes(raw)
            clip = {'id': 7, 'uploadState': {'mediaPath': 'old.mp4'}}
            self.assertEqual(previous_uploaded_metadata(clip, Path(temporary) / 'metadata.json'), previous)
            saved.write_bytes(raw + b' ')
            self.assertIsNone(previous_uploaded_metadata(clip, Path(temporary) / 'metadata.json'))
            file.write_bytes(b'changed after rendering')
            with self.assertRaisesRegex(ValueError, 'changed'):
                validate_replacement_revision(metadata, 7, previous)

    def test_feedback_replacement_keeps_existing_bound_qa_instead_of_claiming_automatic_review(self):
        metadata = {'ownStreamHumanReview': {'acceptanceMode': 'feedback'}}
        with (patch('src.scripts.clip_qa.validate_metadata_qa', side_effect=ValueError('source changed')) as qa,
              patch('src.scripts.clip_auto_publication.validate_publication_review') as automatic):
            with self.assertRaisesRegex(ValueError, 'source changed'):
                validate_replacement_review(metadata)
            qa.assert_called_once_with(metadata)
            automatic.assert_not_called()

    def test_waiting_batch_releases_published_id_but_running_and_forced_jobs_keep_ownership(self):
        from src.scripts.clip_candidate_queue import active_ids
        job = {'status': 'retry_wait', 'clipIds': [7, 8]}
        self.assertEqual(active_ids({'jobs': [job]}, 7), {8})
        self.assertEqual(active_ids({'jobs': [job]}), {7, 8})
        for change in ({'status': 'running'}, {'allowDuplicateTitle': True}):
            self.assertEqual(active_ids({'jobs': [{**job, **change}]}, 7), {7, 8})

    def test_requires_rendered_same_id_revision_and_unchanged_subtitles(self):
        with tempfile.TemporaryDirectory() as temporary:
            srt = Path(temporary) / 'clip.srt'
            srt.write_bytes(b'confirmed subtitles')
            digest = hashlib.sha256(srt.read_bytes()).hexdigest()
            metadata = {'uploadId': 7, 'output': {'srtPath': str(srt)},
                'renderedSubtitles': {'clipId': 7, 'revision': 1, 'renderedRevision': 1,
                    'edits': [{'from': 'old', 'to': 'new'}], 'sha256': digest,
                    'renderedSha256': digest, 'path': str(srt)}}
            validate_replacement_revision(metadata, 7)
            for change in ({'clipId': 8}, {'renderedRevision': 0}, {'edits': []}):
                changed = copy.deepcopy(metadata)
                changed['renderedSubtitles'].update(change)
                with self.assertRaises(ValueError):
                    validate_replacement_revision(changed, 7)
            srt.write_bytes(b'changed after rendering')
            with self.assertRaisesRegex(ValueError, 'changed'):
                validate_replacement_revision(metadata, 7)


class MediaReplacementTests(unittest.TestCase):
    def setUp(self):
        self.detail = {'archive': {'aid': 123, 'title': '人工改过的标题', 'desc': '人工简介\n切片时间：20:56:41 - 20:56:59（直播开始后第18分钟）',
            'copyright': 2, 'source': '直播切片', 'tag': '标签', 'tid': 21, 'attribute': 0,
            'is_only_self': 1, 'is_space_hidden': 0, 'state': -50, 'cover': 'old-cover'},
            'videos': [{'filename': 'old-file', 'cid': 42, 'title': '原P标题', 'desc': '原P简介'}],
            'replace_check': {'can_replace': True}, 'reply': {'state': 1, 'up_selection': True},
            'subtitle': {'allow': True, 'lan': 'zh-CN'}, 'arc_elec': {'state': 0}, 'origin_state': 0}
        self.metadata = {'recordedAt': '2026-10-04 20:38:02', 'window': {'start': 1163.8, 'end': 1193.9}}
        self.uploaded = {'filename': 'new-file', 'cid': 43}

    def test_replaces_only_media_and_generated_time_and_preserves_private_controls(self):
        original = copy.deepcopy(self.detail)
        payload = edit_payload(self.detail, self.uploaded, 'new-cover', self.metadata)
        self.assertEqual(payload['aid'], 123)
        self.assertEqual(payload['is_only_self'], 1)
        self.assertEqual(payload['title'], '人工改过的标题')
        self.assertEqual(payload['videos'], [{'filename': 'new-file', 'cid': 43, 'title': '原P标题', 'desc': '原P简介'}])
        self.assertEqual(payload['desc'], '人工简介\n切片时间：20:57:25 - 20:57:55（直播开始后第19分钟）')
        self.assertTrue(payload['up_close_reply']); self.assertTrue(payload['up_selection_reply'])
        self.assertEqual(payload['open_elec'], 1)
        self.assertEqual(payload['subtitles'], {'lan': 'zh-CN', 'open': 1})
        self.assertEqual(self.detail, original)

    def test_refuses_unsupported_switches_or_nonreplaceable_archives_before_upload(self):
        for change in ({'attribute': 8},):
            changed = copy.deepcopy(self.detail); changed['archive'].update(change)
            with self.assertRaisesRegex(ValueError, 'controls'):
                edit_payload(changed, self.uploaded, 'cover', self.metadata)
        self.detail['replace_check']['can_replace'] = False
        with self.assertRaisesRegex(ValueError, 'replaceable'):
            edit_payload(self.detail, self.uploaded, 'cover', self.metadata)

    def test_private_or_human_copy_changes_during_upload_abort_the_edit(self):
        for field, value in (('is_only_self', 0), ('title', 'new title')):
            current = copy.deepcopy(self.detail); current['archive'][field] = value
            with self.assertRaisesRegex(ValueError, 'changed'):
                unchanged_archive(self.detail, current)

    def test_cannot_reuse_old_media_filename(self):
        with self.assertRaisesRegex(ValueError, 'different'):
            edit_payload(self.detail, {'filename': 'old-file', 'cid': 42}, 'cover', self.metadata)

    def test_social_replacement_preserves_online_description_without_a_live_clock(self):
        payload = edit_payload(self.detail, self.uploaded, 'cover', {'type': 'social_post_video'})
        self.assertEqual(payload['desc'], self.detail['archive']['desc'])
        self.assertEqual(payload['title'], self.detail['archive']['title'])
        self.assertEqual(payload['is_only_self'], 1)

    def test_social_confirmation_updates_same_id_manifest_and_duration_only_when_confirmed(self):
        clip = {'id': 7, 'metadataPath': 'old.json', 'uploadState': {'bvid': 'BVoriginal', 'cid': 42}}
        metadata = {'output': {'mediaPath': 'fast.mp4', 'coverPath': 'cover.jpg'}, 'window': {'duration': 32}}
        result = {'bvid': 'BVoriginal', 'cid': 43, 'filename': 'new-file', 'status': 'confirmed', 'isOnlySelf': 0}
        updated, _ = record_replacement(clip, metadata, result, {}, '用户要求提速', 'now', Path('fast.json'))
        self.assertEqual(updated['id'], 7)
        self.assertEqual(updated['metadataPath'], 'fast.json')
        self.assertEqual(updated['duration'], '00:00:32')
        self.assertEqual(updated['mediaReplacement']['previousMetadataPath'], 'old.json')
        pending, _ = record_replacement(clip, metadata, {**result, 'status': 'submitted'}, {}, '提速', 'now', Path('fast.json'))
        self.assertEqual(pending['metadataPath'], 'old.json')
        self.assertEqual(pending['uploadState']['cid'], 42)

    def test_confirmation_updates_both_registry_and_authoritative_state_without_losing_original_receipt(self):
        clip = {'id': 7, 'uploadState': {'bvid': 'BVoriginal', 'cid': 42, 'mediaPath': 'old.mp4', 'submittedAt': 'original-time'},
                'automaticPublicationAuthorization': {'old': True}, 'reviewPending': True, 'reviewIssues': ['old identity changed']}
        state = {'done': {'1': copy.deepcopy(clip['uploadState']), '2': {'bvid': 'BVother', 'cid': 99}}}
        metadata = {'output': {'mediaPath': 'new.mp4', 'coverPath': 'new.jpg'}}
        result = {'bvid': 'BVoriginal', 'cid': 43, 'filename': 'new-file', 'status': 'confirmed', 'isOnlySelf': 1}
        updated, saved = record_replacement(clip, metadata, result, state, '用户要求修复', 'now')
        self.assertFalse(updated['reviewPending']); self.assertEqual(updated['reviewIssues'], [])
        self.assertNotIn('automaticPublicationAuthorization', updated)
        self.assertEqual(updated['mediaReplacement']['previousUploadState']['cid'], 42)
        self.assertEqual(updated['uploadState']['cid'], 43); self.assertEqual(saved['done']['1']['cid'], 43)
        self.assertEqual(saved['done']['1']['submittedAt'], 'original-time')
        self.assertEqual(saved['done']['2']['cid'], 99)
        self.assertEqual(clip['uploadState']['cid'], 42)


class ReplacementAdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_uploads_file_and_edits_original_bv_without_starting_a_new_archive(self):
        await self.exercise_replacement(False)

    async def test_social_speed_revision_rechecks_its_own_review_before_original_bv_edit(self):
        await self.exercise_replacement(True)

    async def exercise_replacement(self, social):
        from src.scripts.clip_media_replace import replace_existing
        fixture = MediaReplacementTests(); fixture.setUp()
        before = fixture.detail
        after = copy.deepcopy(before); after['videos'][0].update(fixture.uploaded)
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            metadata = {**fixture.metadata, 'output': {'mediaPath': 'rebuilt.mp4', 'coverPath': 'new.jpg'}}
            if social:
                metadata = {'type': 'social_post_video', 'output': metadata['output']}
            file = directory / 'clip.json'; file.write_text(json.dumps(metadata), encoding='utf-8')
            clip = {'metadataPath': str(file), 'uploadState': {'bvid': 'BVoriginal'}}
            instances, edits = [], []

            class Uploader:
                def __init__(self, *args, **kwargs):
                    self.line = None; instances.append(self)

                async def _upload_page(self, page):
                    if self.line != {'upcdn': 'fixture'}:
                        raise AssertionError('Upload line must be selected before uploading')
                    return fixture.uploaded

                async def start(self):
                    raise AssertionError('New archive submission is forbidden')

            class Editor:
                def __init__(self, bvid, meta, **kwargs):
                    self.meta = meta; edits.append((bvid, meta))

                async def _submit(self):
                    pass

            with (patch('bilibili_api.video_uploader.VideoUploader', Uploader),
                  patch('bilibili_api.video_uploader.VideoEditor', Editor),
                  patch('bilibili_api.video_uploader._choose_line', AsyncMock(return_value={'upcdn': 'fixture'})),
                  patch('bilibili_api.video_uploader.upload_cover', AsyncMock(return_value='https://archive.biliimg.com/new.jpg')),
                  patch('bilibili_api.utils.picture.Picture.from_file', return_value=object()),
                  patch('src.scripts.update_cover.load_auth', return_value=('cookie', None)),
                  patch('src.scripts.update_cover.fetch_archive', side_effect=[before, copy.deepcopy(before), after]),
                  patch('src.scripts.clip_auto_publication.validate_publication_review') as live_review,
                  patch('src.scripts.social_post_review.validate_social_post_review') as social_review):
                result = await replace_existing(clip, metadata, directory, 'auth.json')
            self.assertEqual(social_review.call_count, int(social))
            self.assertEqual(live_review.call_count, int(not social))
            self.assertEqual(len(instances), 1); self.assertEqual(edits[0][0], 'BVoriginal')
            self.assertEqual(edits[0][1]['is_only_self'], 1)
            self.assertEqual(result['status'], 'confirmed')
            self.assertTrue((directory / 'SUBMITTED.json').is_file())
