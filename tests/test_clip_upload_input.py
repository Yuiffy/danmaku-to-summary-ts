import asyncio
import hashlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from contextlib import ExitStack, redirect_stdout

from src.scripts import clip_upload_registry as registry
from src.scripts import batch_upload
from src.scripts.clip_upload_errors import has_terminal_upload_error, terminal_upload_error_reason
from src.scripts.clip_upload_input import load_queued_upload_clips
from src.scripts.clip_submission_recovery import validate_queue_submission


class QueuedUploadInputTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for name, value in (("RUNTIME_DIR", self.root), ("REGISTRY_PATH", self.root / "registry.json"),
                            ("QUEUE_PATH", self.root / "queue.json")):
            patched = patch.object(registry, name, value)
            patched.start()
            self.addCleanup(patched.stop)
        self.manifest = self.root / "UPLOAD_MANIFEST.json"
        self.metadata = self.root / "original.json"
        self.source_media = self.root / "source.mp4"
        self.source_srt = self.root / "source.srt"
        self.source_media.write_bytes(b"source media")
        self.source_srt.write_text("source subtitles", encoding="utf-8")
        self._write_reviewed_metadata(self.metadata, "原场次切片", "candidate-4002", 10, 20,
                                      self.root / "original.mp4")
        # A later stream reuses index 1 and drops the old high candidate index.
        self.manifest.write_text(json.dumps({"clips": [{"reviewIndex": 1, "metadata": {
            "mode": "own_stream_fun_review", "uploadReady": True,
            "automaticPublicationRequired": True, "publicationReview": {"status": "needs_review"},
            "copy": {"title": "另一场直播"}}}]}), encoding="utf-8")
        clip = {"id": 4002, "status": "uploading", "reviewIndex": 1,
                "manifestPath": str(self.manifest), "metadataPath": str(self.metadata),
                "mediaPath": str(self.root / "original.mp4"), "coverPath": str(self.root / "cover.jpg"),
                "statePath": str(self.root / "upload_state.json"), "source": "原场次", "title": "原场次切片",
                "prefix": "【小岁】", "tags": ["小岁"], "tid": 21}
        second = self.root / "second.json"
        self._write_reviewed_metadata(second, "原场次另一条切片", "candidate-4010", 30, 40,
                                      self.root / "second.mp4")
        self.records = {"clips": {"4002": clip, "4010": {**clip, "id": 4010, "reviewIndex": 4028232656,
            "title": "原场次另一条切片", "mediaPath": str(self.root / "second.mp4"), "metadataPath": str(second)}}}
        self.job = {"id": "upload-test", "status": "running", "clipIds": [4002, 4010]}
        self.save()

    def _write_reviewed_metadata(self, path, title, candidate_id, start, end, media_path):
        evidence = path.with_name(f"{path.stem}-evidence.json")
        proof = {"candidates": [{"id": candidate_id, "roomId": "25788785",
                                  "start": start, "end": end}],
                 "decisions": [{"candidateId": candidate_id, "status": "original",
                                 "inputDigest": f"input-{candidate_id}", "score": 95,
                                 "searches": [{"query": "具体话题", "bvids": []}]}]}
        evidence.write_text(json.dumps(proof), encoding="utf-8")
        metadata = {
            "copy": {"title": title},
            "output": {"mediaPath": str(media_path)},
            "roomId": "25788785",
            "source": {"mediaPath": str(self.source_media), "srtPath": str(self.source_srt)},
            "window": {"start": start, "end": end},
            "creativeResult": {"status": "edited"},
            "qaResult": {"status": "passed", "issues": []},
            "audioQa": {"status": "passed", "issues": []},
            "curation": {
                "version": 1, "status": "original", "score": 95,
                "candidateId": candidate_id, "inputDigest": f"input-{candidate_id}",
                "sourceWindow": {"start": start, "end": end},
                "sourceMediaPath": str(self.source_media),
                "sourceSrtSha256": hashlib.sha256(self.source_srt.read_bytes()).hexdigest(),
                "evidencePath": str(evidence),
                "evidenceSha256": hashlib.sha256(evidence.read_bytes()).hexdigest(),
            },
        }
        path.write_text(json.dumps(metadata), encoding="utf-8")

    def save(self):
        registry.REGISTRY_PATH.write_text(json.dumps(self.records), encoding="utf-8")
        registry.QUEUE_PATH.write_text(json.dumps({"jobs": [self.job]}), encoding="utf-8")

    def load(self, ids="4002,4010", job="upload-test"):
        return load_queued_upload_clips(ids, job, api=registry)

    def test_replaced_manifest_does_not_change_queued_media_or_drop_ids(self):
        with self.assertRaisesRegex(ValueError, "final publication review"):
            registry.load_upload_manifest(self.manifest, selected_indices={1})
        self.assertEqual(registry.load_upload_manifest(self.manifest, selected_indices={4028232656}), [])
        clips = self.load()
        self.assertEqual([clip["idx"] for clip in clips], [1, 4028232656])
        self.assertEqual(clips[0]["title"], "原场次切片")
        self.assertEqual(clips[0]["path"], str(self.root / "original.mp4"))
        self.assertEqual(clips[0]["cover"], str(self.root / "cover.jpg"))
        self.assertEqual(clips[0]["metadataPath"], str(self.metadata))

    def test_uploader_revalidates_overlap_approval_from_running_job(self):
        self.job.update(clipIds=[4002], sourceOverlapReview={"acceptedAt": "invalid"})
        self.save()
        with self.assertRaisesRegex(ValueError, "人工重合放行校验失败"):
            self.load("4002")

    def test_removed_manifest_is_not_required(self):
        self.manifest.unlink()
        self.assertEqual(len(self.load()), 2)

    def test_feedback_coordinate_approval_survives_manifest_and_stable_queue_input(self):
        from src.scripts.clip_feedback_comments import prepare_comment
        metadata = json.loads(self.metadata.read_text(encoding='utf-8'))
        media = Path(metadata['output']['mediaPath'])
        media.write_bytes(b'rendered media')
        subtitles = self.root / 'rendered.srt'
        subtitles.write_text('1\n00:01:27,000 --> 00:01:30,000\n我又不是岁己啊\n', encoding='utf-8')
        metadata['output']['srtPath'] = str(subtitles)
        clip = self.records['clips']['4002']
        suggestion, approval = prepare_comment(clip, metadata, 1, '重点：我又不是岁己啊', '评论区发坐标', 'now')
        metadata['copy']['commentSuggestions'] = [suggestion]
        metadata['coordinateCommentApproval'] = approval
        self.metadata.write_text(json.dumps(metadata, ensure_ascii=False), encoding='utf-8')
        row = registry.load_upload_manifest(self.metadata)[0]
        self.assertEqual(row['coordinateCommentApproval'], approval)
        clip.update(commentSuggestions=row['commentSuggestions'], coordinateCommentApproval=row['coordinateCommentApproval'], srtPath=str(subtitles))
        self.save()
        queued = self.load()[0]
        self.assertEqual(queued['coordinateCommentApproval'], approval)
        self.assertEqual(queued['commentSuggestions'], [suggestion])

    def test_batch_cli_uses_stable_ids_without_parsing_replaced_manifest(self):
        secrets = self.root / "secrets.json"
        secrets.write_text('{"bilibili":{"cookie":"fixture"}}', encoding="utf-8")
        output = io.StringIO()
        with ExitStack() as stack:
            stack.enter_context(patch.object(sys, "argv", ["batch_upload.py", "--manifest", str(self.manifest),
                "--queue-job", "upload-test", "--queue-ids", "4002,4010", "--dry-run"]))
            stack.enter_context(patch.object(batch_upload, "load_queued_upload_clips", side_effect=self.load))
            parse = stack.enter_context(patch.object(batch_upload, "parse_upload_manifest"))
            stack.enter_context(patch.object(batch_upload, "find_secrets_path", return_value=str(secrets)))
            stack.enter_context(patch.object(batch_upload, "fetch_member_archives", return_value={}))
            stack.enter_context(patch.object(batch_upload, "search_existing_titles", return_value={}))
            stack.enter_context(patch.object(batch_upload, "save_upload_state"))
            stack.enter_context(redirect_stdout(output))
            self.assertEqual(asyncio.run(batch_upload.main()), 0)
            parse.assert_not_called()
        self.assertIn("原场次切片", output.getvalue())
        self.assertIn("4028232656", output.getvalue())
        self.assertNotIn("另一场直播", output.getvalue())

    def test_queue_submission_preserves_reviewed_tags_containing_commas(self):
        reviewed_tags = ["下个, 路口, 见", "小岁"]
        self.records["clips"]["4002"]["tags"] = reviewed_tags
        self.save()
        secrets = self.root / "secrets.json"
        secrets.write_text('{"bilibili":{"cookie":"fixture"}}', encoding="utf-8")

        for multipart in (False, True):
            with self.subTest(multipart=multipart), ExitStack() as stack:
                def load(ids, job):
                    clips = self.load(ids, job)
                    if multipart:
                        clips[0]["parts"] = [{"path": clips[0]["path"], "title": "第一首"}]
                    return clips

                async def submit(clip, credential, prefix, tags, *args, before_submit, **kwargs):
                    before_submit()
                    self.assertEqual(tags, reviewed_tags)
                    return {"idx": clip["idx"], "title": prefix + clip["title"],
                            "status": "ok", "bvid": "BVfixture", "cover": "fixture.jpg"}

                stack.enter_context(patch.object(sys, "argv", ["batch_upload.py", "--manifest", str(self.manifest),
                    "--queue-job", "upload-test", "--queue-ids", "4002", "--tags", ",".join(reviewed_tags)]))
                stack.enter_context(patch.object(batch_upload, "load_queued_upload_clips", side_effect=load))
                stack.enter_context(patch.object(batch_upload, "find_secrets_path", return_value=str(secrets)))
                stack.enter_context(patch.object(batch_upload, "fetch_member_archives", return_value={}))
                stack.enter_context(patch.object(batch_upload, "search_existing_titles", return_value={}))
                stack.enter_context(patch.object(batch_upload, "build_credential"))
                stack.enter_context(patch.object(batch_upload, "UploadPacing"))
                stack.enter_context(patch.object(batch_upload, "save_upload_state"))
                stack.enter_context(patch("clip_upload_registry.clip_upload_enqueue.quality_policy_errors", return_value=[]))
                authorize = stack.enter_context(patch.object(batch_upload, "validate_queue_submission",
                    side_effect=lambda clip, job: validate_queue_submission(clip, job, api=registry)))
                upload = stack.enter_context(patch.object(batch_upload, "upload_one_guarded", side_effect=submit))
                stack.enter_context(redirect_stdout(io.StringIO()))
                self.assertEqual(asyncio.run(batch_upload.main()), 0)
                upload.assert_awaited_once()
                authorize.assert_called_once()

    def test_batch_failure_before_submission_returns_nonzero_without_creating_intent(self):
        secrets = self.root / "secrets.json"
        secrets.write_text('{"bilibili":{"cookie":"fixture"}}', encoding="utf-8")

        async def reject(clip, *args, **kwargs):
            return {"idx": clip["idx"], "title": clip["title"], "status": "error",
                    "error": "tags 不合法或者多于 10 个"}

        with ExitStack() as stack:
            stack.enter_context(patch.object(sys, "argv", ["batch_upload.py", "--manifest", str(self.manifest),
                "--queue-job", "upload-test", "--queue-ids", "4002"]))
            stack.enter_context(patch.object(batch_upload, "load_queued_upload_clips", side_effect=self.load))
            stack.enter_context(patch.object(batch_upload, "find_secrets_path", return_value=str(secrets)))
            stack.enter_context(patch.object(batch_upload, "fetch_member_archives", return_value={}))
            stack.enter_context(patch.object(batch_upload, "search_existing_titles", return_value={}))
            stack.enter_context(patch.object(batch_upload, "build_credential"))
            stack.enter_context(patch.object(batch_upload, "UploadPacing"))
            save = stack.enter_context(patch.object(batch_upload, "save_upload_state"))
            stack.enter_context(patch.object(batch_upload, "upload_one_guarded", side_effect=reject))
            stack.enter_context(redirect_stdout(io.StringIO()))
            self.assertEqual(asyncio.run(batch_upload.main()), 2)
            self.assertFalse(save.call_args.args[1].get('submission_intents'))

    def test_cli_distinguishes_review_failure_from_unreadable_input(self):
        output = io.StringIO()
        with patch.object(sys, "argv", ["batch_upload.py", "--manifest", str(self.manifest)]), redirect_stdout(output):
            self.assertEqual(asyncio.run(batch_upload.main()), 1)
        self.assertIn("上传资料校验失败: final publication review", output.getvalue())
        self.assertTrue(has_terminal_upload_error(output.getvalue()))
        self.assertIn("final publication review has not passed", terminal_upload_error_reason(output.getvalue()))
        output = io.StringIO()
        self.manifest.unlink()
        with patch.object(sys, "argv", ["batch_upload.py", "--manifest", str(self.manifest)]), redirect_stdout(output):
            self.assertEqual(asyncio.run(batch_upload.main()), 1)
        self.assertIn("无法读取上传资料", output.getvalue())
        self.assertTrue(has_terminal_upload_error(output.getvalue()))

    def test_only_explicit_ids_are_loaded_in_requested_order(self):
        self.assertEqual([c["id"] for c in self.load("4010,4002")], [4010, 4002])
        self.assertEqual([c["id"] for c in self.load("4010")], [4010])

    def test_unknown_job_or_nonrunning_job_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "not running"):
            self.load(job="other-job")
        self.job["status"] = "cancelled"
        self.save()
        with self.assertRaisesRegex(ValueError, "not running"):
            self.load()

    def test_ids_outside_job_or_missing_registry_are_rejected(self):
        self.job["clipIds"] = [4002]
        self.save()
        with self.assertRaisesRegex(ValueError, "4010 does not belong"):
            self.load()
        self.job["clipIds"].append(4010)
        del self.records["clips"]["4010"]
        self.save()
        with self.assertRaisesRegex(ValueError, "4010 does not belong"):
            self.load()

    def test_cancellation_and_uploaded_records_are_rejected(self):
        self.job["cancellationRequests"] = {"4002": {"reason": "停止"}}
        self.save()
        with self.assertRaisesRegex(ValueError, "cancelled"):
            self.load()
        del self.job["cancellationRequests"]
        self.records["clips"]["4002"]["uploadCancellation"] = {"jobId": "upload-test"}
        self.save()
        with self.assertRaisesRegex(ValueError, "cancelled"):
            self.load()
        del self.records["clips"]["4002"]["uploadCancellation"]
        self.records["clips"]["4002"]["status"] = "uploaded"
        self.save()
        with self.assertRaisesRegex(ValueError, "already uploaded"):
            self.load()

    def test_current_review_is_still_required(self):
        metadata = json.loads(self.metadata.read_text(encoding="utf-8"))
        metadata.update(mode="own_stream_fun_review", uploadReady=True,
                        automaticPublicationRequired=True, publicationReview={"status": "needs_review"})
        self.metadata.write_text(json.dumps(metadata), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "final publication review"):
            self.load()

    def test_mixed_sessions_and_ambiguous_indices_are_rejected(self):
        self.records["clips"]["4010"]["source"] = "另一场直播"
        self.save()
        with self.assertRaisesRegex(ValueError, "one upload group"):
            self.load()
        self.records["clips"]["4010"]["source"] = "原场次"
        self.records["clips"]["4010"]["reviewIndex"] = 1
        self.save()
        with self.assertRaisesRegex(ValueError, "ambiguous review indices"):
            self.load()

    def test_invalid_id_lists_are_rejected(self):
        for ids in ("", "0", "-1", "4002,4002", "unknown"):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                self.load(ids)
        with self.assertRaisesRegex(ValueError, "requires a job"):
            self.load(job=None)


if __name__ == "__main__":
    unittest.main()
