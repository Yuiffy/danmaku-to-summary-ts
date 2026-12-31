import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from src.scripts.clip_publication_duplicates import duplicate_errors
from src.scripts.clip_qa import validate_metadata_qa


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode()


def sha(file):
    return hashlib.sha256(Path(file).read_bytes()).hexdigest()


class CollabReviewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()

        def file(name, data):
            path = root / name
            path.write_bytes(encode(data) if isinstance(data, dict) else data.encode())
            return str(path)

        inputs, sources, files, shots, edits = [], [], [], [], []
        for i, (camera, t) in enumerate([('host', 40), ('peer', 10)]):
            row = dict(id=camera, roomId=str(i + 1), mediaPath=file(camera + '.flv', camera))
            source = dict(row, srtPath=file(camera + '.srt', 'cue'), xmlPath=file(camera + '.xml', '<i/>'))
            inputs.append(row)
            sources.append(source)
            files.extend(dict(path=p, sha256=sha(p)) for k, p in source.items() if k.endswith('Path'))
            shots.append(dict(sourceId=camera, start=t, end=t + 2, overlays=[]))
            edits.append(dict(k=camera, a=t, b=t + 2, start=2 * i, end=2 * i + 2))
        evidence = dict(version=1, type='collab_evidence', files=files, session=dict(sources=sources, primaryId='host'),
                        media={s['id']: dict(duration=100) for s in sources})
        binding = hashlib.sha256(encode(evidence)).hexdigest()
        dossier = file('dossier.json', dict(evidence, sha256=binding))
        plan = file('plan.json', dict(dossierSha256=binding, shots=shots))
        timeline = file('edit.json', dict(duration=4, shots=edits,
                        sourcePaths={s['id']: s['mediaPath'] for s in sources},
                        reviewedSubs={s['id']: s['srtPath'] for s in sources}))
        video = file('cut.mp4', 'render')
        srt = file('cut.srt', '1\n00:00:00,000 --> 00:00:02,000\n拿上背包\n\n2\n00:00:02,000 --> 00:00:04,000\n出发\n')
        result = file('result.json', dict(sourceBinding=binding, dossier=dossier, fullDecode='passed', media=video,
                      sha256=sha(video), srtSha256=sha(srt), duration=4, clips=2))
        self.path = Path(file('review.json', dict(type='cross_room_collab', mode='cross_room_collab', qaRequired=True,
            duration=4, uploadReady=False, publicCopyPending=True, reviewIndex=1,
            source=dict(inputs=inputs, primaryId='host', multiSource=True, dossierPath=dossier, dossierSha256=binding),
            output=dict(mediaPath=video, coverPath=file('cover.jpg', 'cover')),
            copy=dict(title='旧标题', description='背上背包出发', coverText='出发'),
            candidateSubtitles=dict(path=srt, sha256=sha(srt), revision=1),
            collab=dict(burnedSubtitles=dict(mode='burned', path=srt, sha256=sha(srt)),
                        sha256=dict(media=sha(video), srt=sha(srt)), timelinePath=timeline,
                        planPath=plan, technicalReviewPath=result))))

    def review(self, succeeds=True):
        root = Path(__file__).resolve().parents[1]
        cli = root / 'src/scripts/review_rendered_clip.js'
        env = os.environ.copy()
        if not env.get('DANMAKU_WORKFLOW_RELEASE'):
            candidate = root / 'build/workflow-candidate.json'
            env['DANMAKU_WORKFLOW_RELEASE'] = json.loads(candidate.read_text(encoding='utf-8'))['releaseDir']
        run = subprocess.run(['node', str(cli), '--metadata', str(self.path), '--id', '7', '--review-index', '1',
                              '--title', '拿上背包，一起出发', '--source-kind', 'live_speech',
                              '--review-note', '投', '--feedback-authorized'], env=env, capture_output=True, encoding='utf-8')
        self.assertEqual(run.returncode == 0, succeeds, run.stderr)
        return json.loads(self.path.read_bytes())

    def test_registration_creates_one_pending_id_and_does_not_overwrite_reviewer_edits(self):
        from src.scripts import clip_upload_registry as registry
        index = self.path.parent / 'registry.json'
        queue = self.path.parent / 'queue.json'
        data = json.loads(self.path.read_bytes())
        data['output'].update(srtPath=data['candidateSubtitles']['path'], burnedSubtitles=True)
        data.pop('candidateSubtitles')
        self.path.write_bytes(encode(data))
        with patch.object(registry, 'REGISTRY_PATH', index), patch.object(registry, 'QUEUE_PATH', queue):
            def register(path):
                return registry.main(['import-json', '--manifest', str(path), '--include-pending', '--new-only'])

            self.assertEqual(register(self.path), 0)
            saved = index.read_bytes()
            row, = json.loads(saved)['clips'].values()
            self.assertEqual(row['status'], 'needs_review')
            self.assertEqual(row['srtPath'], data['output']['srtPath'])
            self.assertTrue(row['reviewPending'])
            self.assertEqual(register(self.path), 2)
            moved = self.path.with_name('renamed.json')
            moved.write_bytes(encode(dict(data, reviewIndex=50, copy=dict(data['copy'], title='改过的标题'))))
            self.assertEqual(register(moved), 2)
            self.assertEqual(index.read_bytes(), saved)
            self.assertFalse(queue.exists())
        validate_metadata_qa(self.review())

    def test_conflicting_explicit_burn_status_cannot_be_inferred(self):
        data = json.loads(self.path.read_bytes())
        data['output']['burnedSubtitles'] = False
        self.path.write_bytes(encode(data))
        self.review(False)
        self.assertEqual(self.path.read_bytes(), encode(data))

    def test_approved_composed_transcript_keeps_both_sources_and_rechecks_them(self):
        with self.assertRaises(ValueError):
            validate_metadata_qa(json.loads(self.path.read_bytes()))
        metadata = self.review()
        validate_metadata_qa(metadata)
        self.assertEqual(metadata['copy']['title'], '拿上背包，一起出发')
        self.assertFalse(metadata['ownStreamHumanReview']['audioVisualReviewed'])
        self.assertEqual(metadata['output']['srtPath'], metadata['collab']['burnedSubtitles']['path'])
        for key in ['mediaPath', 'srtPath', 'xmlPath']:
            path = Path(metadata['ownStreamHumanReview']['source']['inputs'][1][key])
            before = path.read_bytes()
            path.write_bytes(b'changed')
            with self.assertRaises(ValueError):
                validate_metadata_qa(metadata)
            path.write_bytes(before)
            if key == 'mediaPath':
                # Restoring bytes alone intentionally does not restore the stat snapshot.
                metadata = self.review()
        path = Path(metadata['collab']['planPath'])
        path.write_text('{}', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'cut plan'):
            validate_metadata_qa(metadata)

    def test_original_or_render_changes_do_not_get_feedback_approval(self):
        before = self.path.read_bytes()
        data = json.loads(before)
        for file in (data['source']['inputs'][0]['mediaPath'], data['output']['mediaPath'],
                     data['candidateSubtitles']['path'], data['collab']['timelinePath']):
            path = Path(file)
            original = path.read_bytes()
            path.write_bytes(b'changed')
            self.review(False)
            self.assertEqual(self.path.read_bytes(), before)
            path.write_bytes(original)

    def test_overlap_uses_each_original_camera_clock_in_both_directions(self):
        meta = self.review()
        def errors(a, b):
            return duplicate_errors([a, b], [], lambda name: meta if name == 'collab.json' else {})
        cut = dict(id=7, metadataPath='collab.json', start=0, duration=4, source='联动', roomId='1')
        for camera, kept, unrelated in [('host', 40, 10), ('peer', 10, 40)]:
            original = next(r for r in meta['source']['inputs'] if r['id'] == camera)
            other = dict(id=8, sourceMediaPath=original['mediaPath'], start=kept, duration=2)
            self.assertTrue(errors(cut, other))
            self.assertTrue(errors(other, cut))
            self.assertFalse(errors(cut, dict(other, start=unrelated)))
