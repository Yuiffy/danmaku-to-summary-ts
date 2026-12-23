import asyncio
import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from src.scripts.stream_activity_review import approve, validate_activity_review
from src.scripts.clip_upload_manifest import load_upload_manifest
from src.scripts.clip_qa import validate_metadata_qa
from src.scripts import batch_upload
from src.scripts import clip_upload_registry as registry
from src.scripts.stream_activity_collections import ensure_collections


class ActivityUploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.media = self.root / 'recording.flv'
        self.srt = self.root / 'recording.srt'
        self.cover = self.root / 'cover.jpg'
        for p in (self.media, self.srt, self.cover):
            p.write_bytes(b'fixture')
        self.parts = []
        for i in range(3):
            p = self.root / f'P{i+1}.mp4'
            p.write_bytes(f'part-{i}'.encode())
            self.parts.append({'activityId': 'a1', 'title': f'影片 {i+1}/3', 'mediaPath': str(p),
                'start': i*1500, 'end': (i+1)*1500, 'duration': 1500, 'actualDuration': 1500,
                'bytes': p.stat().st_size, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()})
        self.metadata = self.root / 'watch.json'
        self.manifest = self.root / 'UPLOAD_MANIFEST.json'
        self.data = {'version': 1, 'type': 'stream_activity_submission', 'kind': 'watch', 'planSignature': 'plan',
            'sourceSnapshot': {'mediaPath': str(self.media), 'mediaBytes': str(self.media.stat().st_size),
                'mediaMtimeNs': str(self.media.stat().st_mtime_ns), 'srtPath': str(self.srt),
                'srtSha256': hashlib.sha256(self.srt.read_bytes()).hexdigest()},
            'source': {'mediaPath': str(self.media), 'srtPath': str(self.srt)},
            'coverage': {'status': 'complete', 'duration': 4500, 'windows': [{'start': 0, 'end': 4500, 'status': 'inspected'}]},
            'activities': [{'id': 'a1', 'kind': 'watch', 'start': 0, 'end': 4500}],
            'window': {'start': 0, 'end': 4500, 'duration': 4500},
            'copy': {'title': '本场同步视听', 'description': '原始音画，完整连续分P', 'coverText': '同步视听'},
            'output': {'parts': self.parts, 'mediaPath': self.parts[0]['mediaPath'], 'coverPath': str(self.cover), 'metadataPath': str(self.metadata)},
            'coverSha256': hashlib.sha256(self.cover.read_bytes()).hexdigest(), 'uploadReady': False,
            'activityReview': {'status': 'pending'}, 'upload': {'prefix': '【小岁】', 'tags': ['同步视听'], 'tid': 21,
                'roomId': '25788785', 'collectionSectionId': 222}}
        self.save()
        self.manifest.write_text(json.dumps({'type': 'bilibili_clip_upload_manifest', 'clips': [{'metadataPath': str(self.metadata)}]}), encoding='utf-8')

    def save(self):
        self.metadata.write_text(json.dumps(self.data, ensure_ascii=False), encoding='utf-8')

    def approved(self):
        approve(self.metadata, '已检查实际观看与完整边界')
        return json.loads(self.metadata.read_text(encoding='utf-8'))

    def test_pending_approval_does_not_authorize_upload_and_manifest_is_one_archive(self):
        with self.assertRaisesRegex(ValueError, 'need review'):
            load_upload_manifest(self.manifest)
        rows = load_upload_manifest(self.manifest, allow_pending_review=True)
        self.assertEqual(len(rows), 1)
        self.assertEqual(len(rows[0]['parts']), 3)
        self.assertTrue(rows[0]['reviewPending'])
        self.approved()
        rows = load_upload_manifest(self.manifest)
        self.assertFalse(rows[0]['reviewPending'])
        self.assertEqual(rows[0]['collectionSectionId'], 222)

    def test_every_P_and_order_are_bound_to_review(self):
        data = self.approved()
        validate_metadata_qa(data)
        for mutate in (lambda x: x['output']['parts'].reverse(), lambda x: x['copy'].update(title='另一个标题'),
                       lambda x: x['upload'].update(collectionSectionId=333)):
            changed = copy.deepcopy(data)
            mutate(changed)
            with self.assertRaisesRegex(ValueError, 'changed after review'):
                validate_activity_review(changed)
        Path(self.parts[2]['mediaPath']).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'P changed'):
            validate_activity_review(data)

    def test_explicit_feedback_accepts_current_cut_without_inventing_independent_review(self):
        event = self.data['activities'][0]
        event['verification'] = {'method': 'independent_local_asr', 'decision': 'uncertain', 'reason': 'end not closed'}
        event['reviewIssues'] = ['end_boundary_unconfirmed']
        self.save()
        with patch('src.scripts.activity_audio_review.check_local_activity', side_effect=ValueError('independent assessment pending')):
            with self.assertRaisesRegex(ValueError, 'independent assessment pending'):
                approve(self.metadata, '投')
        approve(self.metadata, '保留全部现有分P，全投', feedback_authorized=True)
        data = json.loads(self.metadata.read_text(encoding='utf-8'))
        self.assertEqual(data['activityReview']['acceptanceMode'], 'feedback')
        self.assertIs(data['activityReview']['audioVisualReviewed'], False)
        evidence = data['activities'][0]['verification']
        self.assertEqual(evidence['previousVerification'], event['verification'])
        self.assertEqual(evidence['previousReviewIssues'], event['reviewIssues'])
        self.assertEqual(evidence['previousPackageReview'], {'status': 'pending'})
        self.assertEqual(evidence['decision'], 'accepted')
        self.assertEqual(len(load_upload_manifest(self.manifest)[0]['parts']), 3)
        validate_metadata_qa(data)
        for mutate in (lambda d: d['activityReview'].update(authority='automatic'),
                       lambda d: d['activityReview'].update(audioVisualReviewed=True),
                       lambda d: d['activities'][0]['verification'].update(note='different'),
                       lambda d: d['activities'][0]['verification']['window'].update(end=1),
                       lambda d: d['output']['parts'][0].update(end=1)):
            changed = copy.deepcopy(data)
            mutate(changed)
            with self.assertRaises(ValueError):
                validate_metadata_qa(changed)
        self.srt.write_bytes(b'new source')
        with self.assertRaisesRegex(ValueError, 'source evidence changed'):
            validate_metadata_qa(data)

    def test_feedback_keeps_all_song_parts_with_uncertain_trial_boundaries(self):
        self.data['kind'] = 'songs'
        self.data['activities'] = []
        for i, part in enumerate(self.parts):
            part['activityId'] = f'song-{i}'
            self.data['activities'].append(dict(id=part['activityId'], kind='song',
                start=part['start'], end=part['end'], name=part['title'],
                verification={'method': 'independent_local_asr', 'decision': 'uncertain'},
                reviewIssues=['end_boundary_unconfirmed']))
        self.save()
        with self.assertRaises(ValueError):
            approve(self.metadata, '投')
        approve(self.metadata, '三段全部保留，全投', feedback_authorized=True)
        data = json.loads(self.metadata.read_text(encoding='utf-8'))
        self.assertEqual(data['output']['parts'], self.parts)
        self.assertEqual(len(load_upload_manifest(self.manifest)[0]['parts']), 3)
        for event in data['activities']:
            self.assertEqual(event['verification']['previousVerification']['decision'], 'uncertain')
        validate_metadata_qa(data)

    def test_feedback_does_not_accept_changed_media_or_failed_render(self):
        self.data['output']['parts'][0]['actualDuration'] = 1
        self.save()
        before = self.metadata.read_bytes()
        with self.assertRaisesRegex(ValueError, 'rendered duration differs'):
            approve(self.metadata, '全投', feedback_authorized=True)
        self.assertEqual(self.metadata.read_bytes(), before)
        self.data['output']['parts'][0]['actualDuration'] = 1500
        self.save()
        Path(self.parts[0]['mediaPath']).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'P changed'):
            approve(self.metadata, '全投', feedback_authorized=True)

    def test_repaired_detection_transcript_remains_bound_to_review(self):
        transcript = self.root / 'ALIGNED.srt'
        transcript.write_text('原音频重新对齐的字幕', encoding='utf-8')
        self.data['transcript'] = {'path': str(transcript), 'sha256': hashlib.sha256(transcript.read_bytes()).hexdigest(),
            'mode': 'repaired_source_audio'}
        self.save()
        approved = self.approved()
        transcript.write_text('changed', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'transcript changed'):
            validate_activity_review(approved)

    def test_visual_title_evidence_and_source_frame_remain_bound_to_review(self):
        frame = self.root / 'frame.jpg'
        frame.write_bytes(b'original source frame')
        self.data['presentation'] = {'titleEvidence': {'name': '测试电影', 'activityId': 'a1',
            'framePath': str(frame), 'frameSha256': hashlib.sha256(frame.read_bytes()).hexdigest(),
            'method': 'source_frame_reading', 'note': '源画面明确显示作品标题'}}
        self.save()
        approved = self.approved()
        changed = copy.deepcopy(approved)
        changed['presentation']['titleEvidence']['name'] = '另一个作品'
        with self.assertRaisesRegex(ValueError, 'changed after review'):
            validate_activity_review(changed)
        frame.write_bytes(b'another source frame')
        with self.assertRaisesRegex(ValueError, 'title evidence changed'):
            validate_activity_review(approved)

    def test_gaps_and_overlong_parts_reject_approval(self):
        self.data['output']['parts'][1]['start'] += 1
        self.data['output']['parts'][1]['duration'] -= 1
        self.data['output']['parts'][1]['actualDuration'] -= 1
        self.save()
        with self.assertRaisesRegex(ValueError, 'gap'):
            self.approved()
        self.data['output']['parts'][1].update(start=1500, end=3400, duration=1900, actualDuration=1900)
        self.save()
        with self.assertRaisesRegex(ValueError, '30 minutes'):
            self.approved()

    def test_new_song_titles_require_verified_names_and_dates_and_reject_uncertain_performances(self):
        self.data.update(kind='songs', activities=[{'id': 'a1', 'kind': 'song', 'start': 0, 'end': 1500, 'name': '泡泡',
            'verification': {'decision': 'keep'}}], presentation={'version': 2, 'titleFormat': 'song_name_recording_date', 'recordingDate': '2026.10.1'})
        self.data['output']['parts'] = [self.parts[0]]
        self.data['output']['parts'][0]['title'] = '泡泡-2026.10.1'
        self.data['copy']['title'] = '泡泡-2026.10.1'
        self.save(); self.approved()
        for mutate in (lambda d: d['activities'][0].update(name=None),
                       lambda d: d['output']['parts'][0].update(title='演唱 01'),
                       lambda d: d['activities'][0]['verification'].update(decision='uncertain')):
            before = copy.deepcopy(self.data); mutate(self.data); self.save()
            with self.assertRaises(ValueError): self.approved()
            self.data = before

    def test_new_viewing_titles_require_the_work_name_and_preserve_order_and_recording_date(self):
        self.data['activities'][0]['name'] = '雷神3'
        self.data['presentation'] = {'version': 3, 'titleFormat': 'work_name_recording_date', 'recordingDate': '2026.10.1'}
        self.data['copy']['title'] = '《雷神3》｜2026.10.1'
        for index, part in enumerate(self.data['output']['parts']):
            part['title'] = f'《雷神3》 {index+1:02d}/03'
        self.save(); self.approved()
        for mutate in (lambda d: d['activities'][0].update(name=None),
                       lambda d: d['activities'][0].update(name='电影同看'),
                       lambda d: d['output']['parts'][0].update(title='电影同看 01/03'),
                       lambda d: d['copy'].update(title='2026-10-01 20:38｜电影同看'),
                       lambda d: d['presentation'].update(recordingDate='2026.10.2')):
            before = copy.deepcopy(self.data); mutate(self.data); self.save()
            with self.assertRaises(ValueError): self.approved()
            self.data = before

    def test_viewing_aliases_bind_internal_identity_and_reject_original_names_and_film_tags(self):
        self.data['activities'][0]['name'] = '奇异博士'
        self.data['presentation'] = {'version': 4, 'titleFormat': 'work_alias_recording_date', 'recordingDate': '2026.10.1',
            'publicNames': [{'activityId': 'a1', 'name': '奇异博士', 'publicName': '卷毛医生在线画圈'}]}
        self.data['copy'] = {'title': '《卷毛医生在线画圈》｜2026.10.1', 'description': '本场同步视听', 'coverText': '卷毛医生在线画圈'}
        for i, part in enumerate(self.data['output']['parts']):
            part['title'] = f'《卷毛医生在线画圈》 {i+1:02d}/03'
        self.save(); self.approved()
        for mutate in (lambda d: d['copy'].update(description='今天看奇异博士'),
                       lambda d: d['upload'].update(tags=['岁己', '漫威']),
                       lambda d: d['presentation']['publicNames'][0].update(name='另一部'),
                       lambda d: d['presentation']['publicNames'][0].update(publicName='待确认化名'),
                       lambda d: d['presentation']['publicNames'].append(d['presentation']['publicNames'][0].copy()),
                       lambda d: d['output']['parts'][0].update(title='《奇异博士》 01/03')):
            before = copy.deepcopy(self.data); mutate(self.data); self.save()
            with self.assertRaises(ValueError): self.approved()
            self.data = before

    def test_transcript_title_names_are_replayed_from_original_rows_before_publication(self):
        self.srt.write_text('1\n00:00:00,000 --> 00:00:01,000\n现在唱泡泡\n', encoding='utf-8')
        digest = hashlib.sha256(self.srt.read_bytes()).hexdigest()
        self.data['sourceSnapshot']['srtSha256'] = digest
        self.data['transcript'] = {'path': str(self.srt), 'sha256': digest}
        self.data['presentation'] = {'titleEvidence': {'version': 1, 'items': [{'activityId': 'a1', 'name': '泡泡',
            'sourceAlias': '泡泡', 'method': 'source_transcript_reading', 'transcriptPath': str(self.srt), 'transcriptSha256': digest,
            'segments': [{'index': 1, 'start': 0, 'end': 1, 'text': '现在唱泡泡'}], 'note': '原录播报歌名'}]}}
        self.save(); self.approved()
        self.data['presentation']['titleEvidence']['items'][0]['segments'][0]['text'] = '现在唱另一首'
        self.save()
        with self.assertRaisesRegex(ValueError, 'original transcript rows'): self.approved()

    def test_user_title_requires_feedback_authority_and_remains_bound_to_review(self):
        self.data['presentation'] = {'titleEvidence': {'items': [{'activityId': 'a1', 'name': '歌曲甲',
            'method': 'explicit_user_title', 'authority': 'user', 'audioVisualReviewed': False,
            'confirmation': '按这个名字投吧', 'note': '用户接受原音研究结论', 'window': {'start': 0, 'end': 4500}}]}}
        self.save()
        with self.assertRaisesRegex(ValueError, 'explicit feedback publication'):
            self.approved()
        approve(self.metadata, '用户确认歌名后说投吧', feedback_authorized=True)
        data = json.loads(self.metadata.read_text(encoding='utf-8'))
        validate_metadata_qa(data)
        from src.scripts.activity_titles_review import check_title_evidence
        for mutate in (lambda d: d['activityReview'].update(authority='automatic'),
                       lambda d: d['activityReview'].pop('acceptanceMode'),
                       lambda d: d['presentation']['titleEvidence']['items'][0].update(audioVisualReviewed=True),
                       lambda d: d['presentation']['titleEvidence']['items'][0].update(confirmation=''),
                       lambda d: d['presentation']['titleEvidence']['items'][0]['window'].update(start=1)):
            changed = copy.deepcopy(data)
            mutate(changed)
            with self.assertRaisesRegex(ValueError, 'explicit feedback publication'):
                check_title_evidence(changed, {'a1': changed['activities'][0]}, lambda _: None)
        changed = copy.deepcopy(data)
        changed['presentation']['titleEvidence']['items'][0]['name'] = '另一首'
        with self.assertRaisesRegex(ValueError, 'changed after review'):
            validate_activity_review(changed)

    def test_catalog_title_context_evidence_is_validated_and_replayed(self):
        self.srt.write_text('1\n00:00:10,000 --> 00:00:12,000\n唱不唱黑猫呀\n\n'
                            '2\n00:00:13,000 --> 00:00:15,000\n好久没唱黑猫了\n', encoding='utf-8')
        digest = hashlib.sha256(self.srt.read_bytes()).hexdigest()
        lyrics = '作词 : 甲\n可是我是只黑猫\n黑猫在夜里走\n'
        catalog = {'provider': 'netease', 'id': '1810729667', 'name': '黑猫', 'artists': ['甲'],
                   'lyrics': lyrics, 'lyricSha256': hashlib.sha256(lyrics.encode('utf-8')).hexdigest(),
                   'url': 'https://music.163.com/song?id=1810729667'}
        item = {'activityId': 'a1', 'name': '黑猫', 'method': 'catalog_title_context_match',
                'titleAlias': {'value': '黑猫', 'matchedWorkKey': '黑猫', 'source': 'recording_summary_hint'},
                'transcriptPath': str(self.srt), 'transcriptSha256': digest,
                'catalog': catalog, 'matches': [], 'note': '报幕与目录绑定',
                'segments': [{'index': 1, 'start': 10.0, 'end': 12.0, 'text': '唱不唱黑猫呀'},
                             {'index': 2, 'start': 13.0, 'end': 15.0, 'text': '好久没唱黑猫了'}]}
        self.data['transcript'] = {'path': str(self.srt), 'sha256': digest}
        activity = self.data['activities'][0]
        activity.update(start=100, end=200)  # 报幕行须落在活动窗口之外
        self.data['presentation'] = {'titleEvidence': {'version': 1, 'items': [item]}}
        from src.scripts.activity_titles_review import check_title_evidence
        self.assertEqual(check_title_evidence(self.data, {'a1': activity},
                                              lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()), {'a1': '黑猫'})
        changed = copy.deepcopy(self.data)
        changed['presentation']['titleEvidence']['items'][0]['segments'][0]['text'] = '唱别的东西'
        with self.assertRaisesRegex(ValueError, 'catalog title context differs'):
            check_title_evidence(changed, {'a1': changed['activities'][0]},
                                 lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest())
        item2 = copy.deepcopy(item)
        item2['matches'] = [{'segmentIndices': [1], 'lyric': '黑猫在夜里走'}]
        changed2 = copy.deepcopy(self.data)
        changed2['presentation']['titleEvidence']['items'][0] = item2
        with self.assertRaisesRegex(ValueError, 'catalog title context evidence'):
            check_title_evidence(changed2, {'a1': changed2['activities'][0]},
                                 lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest())

    @patch('bilibili_upload_capabilities.fetch_capabilities', return_value={
        'maxParts': 100, 'collectionAllowed': True, 'multipartCollectionAllowed': True, 'externalSubtitlesAllowed': False,
        'maxFileBytes': 16*1024**3, 'maxVideoSeconds': 10800})
    @patch('bilibili_upload_capabilities.load_cookie', return_value='fixture')
    @patch.object(batch_upload.video_uploader, 'VideoUploader')
    @patch.object(batch_upload.video_uploader, 'VideoUploaderPage')
    @patch.object(batch_upload, 'MentionVideoMeta')
    @patch('bilibili_upload._load_mention_cache', return_value={})
    @patch.object(batch_upload.Picture, 'from_file')
    @patch.object(batch_upload, 'validate_video_stream', return_value=(True, ''))
    def test_multipart_uploader_submits_once_with_all_pages_in_order(self, valid, picture, cache, meta, page, uploader, cookie, capabilities):
        self.approved()
        clip = load_upload_manifest(self.manifest)[0]
        uploader.return_value.start = AsyncMock(return_value={'bvid': 'BV1TEST', 'aid': 111})
        result = asyncio.run(batch_upload.upload_one(clip, object(), clip['prefix'], clip['tags'], 21, ''))
        self.assertEqual(result['status'], 'ok')
        self.assertEqual(page.call_count, 3)
        self.assertEqual([call.kwargs['path'] for call in page.call_args_list], [p['mediaPath'] for p in self.parts])
        uploader.return_value.start.assert_awaited_once()
        self.assertEqual(uploader.call_args.kwargs['line'], batch_upload.video_uploader.Lines.BDA2)
        self.assertEqual(len(uploader.call_args.kwargs['pages']), 3)
        self.assertEqual(meta.call_args.kwargs['desc'], self.data['copy']['description']
                         + '\n@岁己SUI  直播间：https://live.bilibili.com/25788785')
        self.assertIn({'type': 2, 'raw_text': '岁己SUI', 'biz_id': '1954091502'},
                      meta.call_args.kwargs['desc_v2_nodes'])
        from src.scripts.clip_upload_progress import read_progress
        progress = read_progress(clip)
        self.assertEqual(progress['totalParts'], 3)
        self.assertEqual(progress['phase'], 'completed')
        self.assertEqual(progress['overallPercent'], 100)

    @patch('bilibili_upload_capabilities.fetch_capabilities', return_value={
        'maxParts': 1, 'collectionAllowed': True, 'multipartCollectionAllowed': True, 'externalSubtitlesAllowed': True,
        'maxFileBytes': 16*1024**3, 'maxVideoSeconds': 10800})
    @patch('bilibili_upload_capabilities.load_cookie', return_value='fixture')
    @patch.object(batch_upload.video_uploader, 'VideoUploader')
    def test_closed_multipart_permission_preserves_bundle_without_submitting_pages(self, uploader, cookie, capabilities):
        self.approved()
        clip = load_upload_manifest(self.manifest)[0]
        result = asyncio.run(batch_upload.upload_one(clip, object(), clip['prefix'], clip['tags'], 21, ''))
        self.assertEqual(result['status'], 'capability_blocked')
        self.assertIn('multipart permission unavailable', result['error'])
        uploader.assert_not_called()
        self.assertEqual(len(load_upload_manifest(self.manifest)[0]['parts']), 3)

    @patch.object(batch_upload, 'fetch_member_archives', return_value={})
    @patch.object(batch_upload, 'wait_for_upload_available', new_callable=AsyncMock, return_value=(True, ''))
    @patch.object(batch_upload, 'upload_one', new_callable=AsyncMock, return_value={'status': 'ok', 'bvid': 'BV1TEST'})
    @patch.object(batch_upload, 'enrich_upload_result', side_effect=lambda x, _: x)
    @patch.object(batch_upload, 'attach_video_to_collection', new_callable=AsyncMock)
    def test_activity_collection_override_beats_ordinary_sui_route(self, attach, enrich, upload, wait, archives):
        self.approved()
        clip = load_upload_manifest(self.manifest)[0]
        asyncio.run(batch_upload.upload_one_guarded(clip, object(), '', [], 21, '', '', 30, 0, 9482593))
        self.assertEqual(attach.call_args.kwargs['collection_section_id'], 222)

    @patch.object(registry.subprocess, 'run')
    def test_queue_runs_one_multipart_archive_with_a_long_upload_timeout(self, run):
        self.approved()
        clip = load_upload_manifest(self.manifest)[0]
        clip.update(statePath=str(self.root / 'upload_state.json'), id=100)
        run.return_value.returncode = 0
        run.return_value.stdout = '[OK] uploaded'
        run.return_value.stderr = ''
        result = registry.run_batch([clip], {'timeoutSeconds': 1800})
        self.assertEqual(result.returncode, 0)
        run.assert_called_once()
        self.assertEqual(run.call_args.kwargs['timeout'], 14400)


class ActivityCollectionTests(unittest.TestCase):
    @patch('src.scripts.stream_activity_collections.create_collection_season')
    @patch('src.scripts.stream_activity_collections.list_collection_seasons')
    def test_existing_collections_reused_without_duplicates(self, listing, create):
        listing.return_value = [
            {'season': {'id': 11, 'title': '岁己歌切'}, 'sections': {'sections': [{'id': 111}]}},
            {'season': {'id': 22, 'title': '岁己同步视听'}, 'sections': {'sections': [{'id': 222}]}}]
        result = ensure_collections(object(), apply=True)
        self.assertEqual(result['songs']['sectionId'], 111)
        self.assertEqual(result['watch']['sectionId'], 222)
        create.assert_not_called()


if __name__ == '__main__':
    unittest.main()
