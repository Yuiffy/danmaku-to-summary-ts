import unittest

from src.scripts.clip_publication_duplicates import duplicate_errors


class ClipPublicationDuplicatesTests(unittest.TestCase):
    def setUp(self):
        self.old = {'id': 3700, 'status': 'uploaded', 'title': 'Original title',
                    'sourceMediaPath': r'D:\recordings\录制-25788785-20261021-220029-854-source.flv',
                    'start': '01:14:31.539', 'duration': 244.681,
                    'uploadState': {'bvid': 'BVOLD'}}
        self.new = {**self.old, 'id': 3701, 'status': 'review', 'title': 'Changed title',
                    'start': 4546.289, 'duration': 169.931, 'uploadState': {},
                    'mediaPath': 'new-render.mp4', 'metadataPath': 'new.json'}

    def errors(self, clips=None, records=None, metadata=None):
        return duplicate_errors(clips or [self.new], records or [self.old, self.new],
                                lambda key: (metadata or {}).get(key, {}))

    def test_renamed_contained_highlight_is_blocked_by_prior_bv(self):
        errors = self.errors()
        self.assertEqual(len(errors), 1)
        self.assertIn('3700 (BVOLD)', errors[0])

    def test_small_boundary_change_and_archive_root_move_do_not_reset_identity(self):
        self.new['sourceMediaPath'] = self.old['sourceMediaPath'].replace('D:', 'E:')
        self.assertTrue(self.errors(metadata={'new.json': {'window': {'start': 4500, 'end': 4720}}}))

    def test_legacy_review_record_is_compared_using_source_label_and_clock(self):
        self.old.pop('sourceMediaPath')
        for clip in (self.old, self.new):
            clip.update(source='小岁 直播 2026-10-21 22:00:29', roomId='25788785')
        self.assertTrue(self.errors())

    def test_missing_registry_source_path_reads_metadata_despite_changed_source_label(self):
        source = self.old.pop('sourceMediaPath')
        self.old.update(metadataPath='old.json', source='Old recording description', roomId='25788785')
        self.new.update(source='Updated recording description', roomId='25788785')
        self.assertTrue(self.errors(metadata={'old.json': {'source': {'mediaPath': source}}}))

    def test_feedback_acceptance_and_revised_media_cannot_bypass_overlap(self):
        self.assertTrue(self.errors(metadata={'new.json': {
            'editorialReplan': {'acceptanceMode': 'feedback', 'checkedPeers': []},
            'window': {'start': 4546.289, 'end': 4716.22}}}))

    def test_two_incoming_ids_cannot_reserve_same_content(self):
        self.old['status'] = 'review'
        self.old.pop('uploadState')
        self.assertTrue(self.errors(clips=[self.old, self.new]))
        self.assertEqual(self.errors(), [])  # An unrelated unapproved draft is not a reservation.

    def test_same_id_and_different_recordings_are_allowed(self):
        self.assertEqual(self.errors(clips=[self.old]), [])
        self.new['sourceMediaPath'] = self.new['sourceMediaPath'].replace('20261021', '20261022')
        self.assertEqual(self.errors(), [])

    def test_unresolved_submission_reserves_coverage_after_job_failure_or_cancellation(self):
        self.old.update(status='failed', uploadState={}, mediaPath='old.mp4', statePath='state.json')
        for status in ('failed', 'review', 'cancelled'):
            self.old['status'] = status
            self.assertTrue(self.errors(metadata={'state.json': {'submission_intents': {
                'media:bound': {'mediaPath': 'old.mp4', 'title': 'Previously submitted title'}}}}))
        self.assertEqual(self.errors(), [])

    def test_shared_short_context_tail_is_allowed(self):
        self.new.update(start=4710, duration=150)
        self.assertEqual(self.errors(), [])

    def test_reviewed_precision_checks_retained_intervals_in_both_directions(self):
        self.old.update(start=100, duration=115)
        self.new.update(start=100, duration=1100)
        precision = {'window': {'start': 100, 'end': 1200, 'duration': 25},
                     'creativeResult': {'status': 'edited'}, 'qaResult': {'status': 'passed'},
                     'editPlan': {'version': 1, 'mode': 'editorial', 'sourceId': 'source',
                                  'sourceWindow': {'start': 100, 'end': 1200},
                                  'keep': [{'start': 100, 'end': 105}, {'start': 1180, 'end': 1200}]}}
        self.assertEqual(self.errors(metadata={'new.json': precision}), [])
        self.new.update(status='uploaded'); self.old.update(status='review', uploadState={})
        self.assertEqual(self.errors(clips=[self.old], metadata={'new.json': precision}), [])
        self.old.update(start=1180, duration=20)
        self.assertTrue(self.errors(clips=[self.old], metadata={'new.json': precision}))

    def test_bound_local_montage_compares_only_retained_intervals_without_creative_result(self):
        bounds = dict(start=100, end=9100)
        plan = dict(version=1, mode='editorial', sourceId='source', sourceWindow=bounds,
                    keep=[dict(start=100, end=110), dict(start=9090, end=9100)])
        hashes = dict(video='a' * 64, subtitles='b' * 64)
        source = dict(mediaPath=self.new['sourceMediaPath'])
        binding = dict(version=1, kind='verified_editorial', sourceSnapshot=source, editPlan=plan, **hashes)
        review = dict(version=1, authority='human', status='approved', clipId=self.new['id'],
                      source=source, verifiedEditPlan=plan, artifactWindow=bounds, digests=hashes)
        meta = dict(mode='local_review', uploadReady=True, window=dict(bounds, duration=20),
                    editPlan=plan, manualRevisionSource=binding, ownStreamHumanReview=review)
        self.assertFalse(self.errors(metadata={'new.json': meta}))
        for bad in [dict(meta, uploadReady=False), dict(meta, window=dict(bounds, duration=25)),
                    dict(meta, manualRevisionSource=dict(binding, video='c' * 64)),
                    dict(meta, ownStreamHumanReview=dict(review, clipId=999))]:
            self.assertTrue(self.errors(metadata={'new.json': bad}))
        self.old.update(start=9090, duration=10)
        self.assertTrue(self.errors(metadata={'new.json': meta}))

    def test_invalid_or_unreviewed_precision_does_not_hide_outer_overlap(self):
        for keep in ([], [{'start': 6000, 'end': 6020}], [{'start': 4600, 'end': 4590}], [None]):
            metadata = {'window': {'start': 4546.289, 'end': 4716.22},
                        'creativeResult': {'status': 'edited'}, 'qaResult': {'status': 'passed'},
                        'editPlan': {'version': 1, 'mode': 'editorial', 'sourceId': 'source',
                                     'sourceWindow': {'start': 4546.289, 'end': 4716.22}, 'keep': keep}}
            self.assertTrue(self.errors(metadata={'new.json': metadata}))

    def test_same_rendered_file_is_blocked_without_source_windows(self):
        self.old = {'id': 1, 'status': 'uploaded', 'mediaPath': r'D:\clips\one.mp4'}
        self.new = {'id': 2, 'status': 'review', 'mediaPath': 'd:/clips/one.mp4'}
        self.assertTrue(self.errors())

    def test_full_archive_and_independent_highlight_have_different_purposes(self):
        self.old['activityReviewRequired'] = True
        self.old['prefix'] = '【岁己同步视听】'
        self.assertEqual(self.errors(), [])
        self.new.update(activityReviewRequired=True, prefix=self.old['prefix'])
        self.assertTrue(self.errors())
        self.assertTrue(self.errors(metadata={'new.json': {'type': 'stream_activity_submission', 'kind': 'watch'}}))

    def test_multipart_gaps_are_not_duplicate_coverage(self):
        for clip in (self.old, self.new):
            clip.update(gameReviewRequired=True)
        self.old['parts'] = [{'start': 0, 'end': 100}, {'start': 500, 'end': 600}]
        self.new['parts'] = [{'start': 200, 'end': 300}]
        self.assertEqual(self.errors(), [])
        self.new['parts'] = [{'start': 510, 'end': 570}]
        self.assertTrue(self.errors())

    def test_compilation_output_duration_is_not_treated_as_source_coverage(self):
        self.old.update(publicationKind='game_highlight_compilation', start=0, duration=1200)
        self.new.update(start=100, duration=100)
        self.assertEqual(self.errors(), [])

    def test_keyword_bundle_compares_original_member_windows_in_both_directions(self):
        source = self.old['sourceMediaPath']
        self.new.update(publicationKind='keyword_topic_bundle', sourceMediaPath=source, start=0, duration=40)
        bundle = {'source': {'mediaPath': 'synthetic-source.mp4'}, 'candidateBundle': {
            'originalSourceMediaPath': source, 'mappings': [{'originalWindow': {'start': 4546.289, 'end': 4716.22}},
                {'originalWindow': {'start': 6000, 'end': 6020}}]}}
        self.assertTrue(self.errors(metadata={'new.json': bundle}))
        self.new.update(status='queued'); self.old.update(status='review', uploadState={})
        self.assertTrue(self.errors(clips=[self.old], metadata={'new.json': bundle}))


if __name__ == '__main__':
    unittest.main()
