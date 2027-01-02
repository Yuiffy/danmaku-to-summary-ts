import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from src.scripts.python import clip_qwen_check as qwen


class QwenConcurrencyTest(unittest.TestCase):
    def test_transcription_does_not_block_but_game_still_does(self):
        processes = [SimpleNamespace(info={'name': 'python.exe'})]
        psutil = SimpleNamespace(process_iter=lambda attrs: processes, Process=unittest.mock.Mock(),
                                 BELOW_NORMAL_PRIORITY_CLASS=1)
        request = {'start': 0, 'duration': 1, 'windows': [[0, 1]]}
        with (patch.dict(sys.modules, psutil=psutil),
              patch.object(qwen.Path, 'exists', return_value=True),
              patch.object(qwen.Path, 'is_file', return_value=False),
              patch.object(qwen.threading, 'Thread') as monitor):
            # With the transcription lock present, reach the model check without loading CUDA.
            with self.assertRaises(SystemExit) as missing_model:
                qwen.check(request)
            self.assertEqual(missing_model.exception.code, 76)
            monitor.return_value.start.assert_called_once()
            processes.append(SimpleNamespace(info={'name': 'DeltaForce.exe'}))
            with self.assertRaises(SystemExit) as game:
                qwen.check(request)
            self.assertEqual(game.exception.code, 75)
