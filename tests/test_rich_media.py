import importlib.util
from fractions import Fraction
from io import BytesIO
import unittest
from types import SimpleNamespace

from src.scripts.clipping import rich_media, rich_verify


class FakeReader:
    start_time = 34_000
    streams = SimpleNamespace(video=[SimpleNamespace(average_rate=60)])

    def seek(self, target, backward):
        self.seek_target = target

    def decode(self, **_):
        for time in (.034, .051, .067, .084, .150):
            yield SimpleNamespace(time=time)


class ClockTests(unittest.TestCase):
    def test_review_reuses_first_and_last_frames_and_both_sides_of_every_join(self):
        cuts = rich_verify.review_cuts(3, [{'at': 0}, {'at': 1.333}, {'at': 2.125}])
        self.assertEqual([label for label, _ in cuts], ['opening', 'out 1', 'in 2', 'out 2', 'in 3', 'tail'])
        self.assertEqual([round(t, 3) for _, t in cuts], [.05, 1.283, 1.383, 2.075, 2.175, 2.95])
        self.assertEqual(len(rich_verify.review_cuts(.7, [{'at': 0}])), 2)

    def test_packet_origin_and_nearest_frame(self):
        result = list(rich_media.video_frames(FakeReader(), [0, .015, .032, .034]))
        self.assertEqual([round(t, 3) for _, t in result], [0, .017, .033, .033])

    def test_no_silent_cloning_across_source_gaps(self):
        with self.assertRaisesRegex(ValueError, '时间跳变'):
            list(rich_media.video_frames(FakeReader(), [.083]))


@unittest.skipUnless(importlib.util.find_spec('av') and importlib.util.find_spec('numpy'),
                     'rich-edit video extras not installed')
class LosslessPlateTests(unittest.TestCase):
    def test_intermediate_preserves_every_plane_and_frame_time(self):
        import av
        import numpy as np
        rng = np.random.default_rng(5)
        # Include repeated frames, fine detail and non-macroblock-aligned height.
        images = [rng.integers(0, 256, size=(108, 128), dtype=np.uint8) for _ in range(7)]
        images.insert(2, images[1])
        for codecs in [set(), av.codecs_available]:
            with self.subTest(x264='libx264' in codecs):
                data = BytesIO()
                with av.open(data, 'w', format='matroska') as out:
                    track = rich_media.lossless_video(out, 60, codecs, 128, 72)
                    self.assertEqual(track.codec_context.name, 'libx264' if 'libx264' in codecs else 'ffv1')
                    for n, pixels in enumerate(images):
                        v = av.VideoFrame.from_ndarray(pixels, format='yuv420p')
                        v.time_base, v.pts = Fraction(1, 60), n
                        out.mux(track.encode(v))
                    out.mux(track.encode(None))
                data.seek(0)
                with av.open(data) as src:
                    decoded = list(src.decode(video=0))
                    self.assertEqual(len(decoded), len(images))
                    for n, frame in enumerate(decoded):
                        self.assertLessEqual(abs(frame.time-n/60), .00051)
                        np.testing.assert_array_equal(frame.to_ndarray(format='yuv420p'), images[n])


@unittest.skipUnless(importlib.util.find_spec('scipy') and importlib.util.find_spec('numpy'),
                     'rich-edit audio verification extras not installed')
class AudioTests(unittest.TestCase):
    def setUp(self):
        import numpy as np
        from scipy.signal import resample_poly
        self.np = np
        self.src = np.random.default_rng(4).normal(0, .025, (96000, 2)).astype('f')
        self.mix = resample_poly(self.src.mean(axis=1), 1, 3)
        self.spans = [dict(start=125.21, at=0, until=1), dict(start=133.75, at=1, until=2)]

    def run_check(self, signal, effects=()):
        return rich_verify.voice_windows(self.spans, effects, [self.src[:48000], self.src[48000:]], signal)

    def test_checks_every_span_ignoring_inserted_sound(self):
        self.mix[1600:4100] = .6
        windows, seams, issues = self.run_check(self.mix, [dict(start=.09, end=.3)])
        self.assertFalse(issues)
        self.assertEqual(len(windows), 2)
        self.assertAlmostEqual(windows[0]['source'], 125.21+windows[0]['at'])
        self.assertGreaterEqual(windows[0]['at'], .36)
        self.assertAlmostEqual(windows[1]['source'], 133.75+windows[1]['at']-1)
        self.assertEqual([w['offsetMs'] for w in windows], [0,0])
        self.assertEqual(len(seams), 1)
        self.assertFalse(seams[0]['flagged'])

    def test_delayed_segment_is_not_hidden_by_other_good_cuts(self):
        self.mix[16000:] = self.np.roll(self.mix[16000:], 960)
        windows, _, issues = self.run_check(self.mix)
        self.assertEqual(abs(windows[1]['offsetMs']), 60)
        self.assertTrue(any('留段 2' in x for x in issues))

    def test_silence_fails_even_if_marked_as_effect(self):
        windows, _, issues = self.run_check(self.mix*0, [dict(start=0, end=2)])
        self.assertEqual(len(issues), 2)
        self.assertEqual(windows[0]['corr'], 0)

    def test_cut_pop_is_reported_in_output_seconds(self):
        self.mix[16000] = .96
        _, seams, issues = self.run_check(self.mix)
        self.assertTrue(issues)
        self.assertTrue(seams[0]['flagged'])
        self.assertEqual(seams[0]['at'], 1)
