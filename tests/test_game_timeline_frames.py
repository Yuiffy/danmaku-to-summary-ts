import importlib.util
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "src/scripts/python/game_timeline_frames.py"
spec = importlib.util.spec_from_file_location("game_timeline_frames", SCRIPT)
timeline = importlib.util.module_from_spec(spec)
spec.loader.exec_module(timeline)


@unittest.skipUnless(shutil.which("ffmpeg") and importlib.util.find_spec("av")
                     and importlib.util.find_spec("PIL"), "Optional FLV decoder unavailable")
class TimelineExtraction(unittest.TestCase):
    def test_b_frames_offset_keyframe_and_tail(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            media = base / "fixture.flv"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                            "nullsrc=s=160x90:r=10:d=3,geq=lum='30+6*N':cb=128:cr=128",
                            "-c:v", "libx264", "-g", "10", "-bf", "2", "-sc_threshold", "0",
                            "-output_ts_offset", "2", str(media)], check=True)
            import av
            with av.open(str(media)) as container:
                origin = container.start_time / av.time_base
                values = [(frame.time - origin, frame.to_image().getpixel((10, 10))[0])
                          for frame in container.decode(video=0)]
            targets = [{"time": time, "path": str(base / f"{i}.jpg")}
                       for i, time in enumerate((0, .51, .99, 1, 1.04, 2.81, 3.5))]
            timeline.extract(str(media), targets)
            for target in targets[:-1]:
                expected = next(color for t, color in values if t >= target["time"] - 1e-6)
                with Image.open(target["path"]) as image:
                    self.assertEqual(image.size, (480, 270))
                    self.assertAlmostEqual(image.getpixel((10, 10))[0], expected, delta=2)
            self.assertFalse(Path(targets[-1]["path"]).exists())
