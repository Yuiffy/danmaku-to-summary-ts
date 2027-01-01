import importlib.util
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
    def test_packet_origin_and_nearest_frame(self):
        result = list(rich_media.video_frames(FakeReader(), [0, .015, .032, .034]))
        self.assertEqual([round(t, 3) for _, t in result], [0, .017, .033, .033])

    def test_no_silent_cloning_across_source_gaps(self):
        with self.assertRaisesRegex(ValueError, '时间跳变'):
            list(rich_media.video_frames(FakeReader(), [.083]))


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
