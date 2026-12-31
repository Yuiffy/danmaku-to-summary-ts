"""Offline, one-shot second opinion for a registered clip. Audio stays in memory."""
import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[3]
CACHE = Path.home() / '.cache'
GAMES = ('deltaforce', 'dfgame-win64', 'htgame', 'endfield')


def busy():
    import psutil
    if (ROOT / 'src/scripts/.whisper_lock').exists():
        return True
    for proc in psutil.process_iter(['name']):
        name = (proc.info['name'] or '').lower()
        if name.startswith(GAMES) or name.endswith(('-win64-shipping.exe', '-win64-shippingclient.exe')):
            return True
    return False


def watch():
    while True:
        time.sleep(1)
        if busy():
            os._exit(75)


def check(request):
    start, duration = request['start'], request['duration']
    windows = request['windows']
    if not (start >= 0 and 0 < duration <= 600 and 1 <= len(windows) <= 80):
        raise ValueError('invalid clip')
    if not all(0 <= a < b <= duration and b - a <= 30 for a, b in windows):
        raise ValueError('invalid window')
    import psutil
    if os.name == 'nt':
        psutil.Process().nice(psutil.BELOW_NORMAL_PRIORITY_CLASS)
    if busy():
        sys.exit(75)
    threading.Thread(target=watch, daemon=True).start()
    model = CACHE / 'modelscope/hub/models/Qwen/Qwen3-ASR-0___6B'
    deps = CACHE / 'danmaku-asr/qwen-asr-0.0.6'
    if not (model / 'model.safetensors').is_file() or not (deps / 'qwen_asr').is_dir():
        sys.exit(76)
    sys.path.insert(0, str(deps))
    os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', TOKENIZERS_PARALLELISM='false',
                      OMP_NUM_THREADS='2', MKL_NUM_THREADS='2', OPENBLAS_NUM_THREADS='2')
    import numpy as np
    import torch
    if not torch.cuda.is_available() or torch.cuda.mem_get_info()[0] < 5 * 1024**3:
        sys.exit(75)
    from qwen_asr import Qwen3ASRModel
    audio = subprocess.check_output([
        request['ffmpeg'], '-v', 'error', '-nostdin', '-threads', '1', '-ss', str(start),
        '-i', request['file'], '-t', str(duration), '-vn', '-af', 'aresample=async=1:first_pts=0',
        '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'
    ], timeout=90, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    pcm = np.frombuffer(audio, dtype='<f4')
    if len(pcm) / 16000 < duration - .5:
        sys.exit(77)
    engine = Qwen3ASRModel.from_pretrained(str(model), dtype=torch.bfloat16, device_map='cuda:0',
                                           max_inference_batch_size=8, max_new_tokens=256)
    context = '岁己、小岁、饼干岁' if request['roomId'] == '25788785' else ''
    clips = [(pcm[round(a*16000):round(b*16000)].copy(), 16000) for a, b in windows]
    return [row.text for row in engine.transcribe(audio=clips, language='Chinese', context=context)]


if __name__ == '__main__':
    with contextlib.redirect_stdout(sys.stderr):
        result = check(json.load(sys.stdin))
    print(json.dumps(result, ensure_ascii=False))
