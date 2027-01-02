"""Local AV adapter for clips:rich. No registry, network, model or publishing calls."""
from fractions import Fraction
from pathlib import Path
import json
import math
import sys


def start_seconds(container):
    return (container.start_time or 0) / 1_000_000


def video_frames(container, seconds):
    """Decode the nearest frame, retaining original PTS. Seek only across real gaps."""
    origin = start_seconds(container)
    rate = float(container.streams.video[0].average_rate or 30)
    tolerance = min(.10, max(.025, .78 / rate))
    stream = None
    previous = current = None
    for second in seconds:
        target = origin + second
        if stream is None or current.time < target-2 or (previous and target < previous.time-.0001):
            container.seek(max(0, int((target-.1)*1e6)), backward=True)
            stream = container.decode(video=0)
            previous, current = None, next(stream, None)
        if current is None:
            raise ValueError(f'视频提前结束 {second:.3f}s')
        while current.time < target:
            frame = next(stream, None)
            if frame is None:
                break
            previous, current = current, frame
        best = previous if previous and abs(target-previous.time) < abs(current.time-target) else current
        if abs(best.time-target) > tolerance:
            raise ValueError(f'画面时间跳变 {second:.3f}s, PTS {best.time-origin:.3f}s')
        yield best, best.time-origin


def sheet(images, dest):
    from PIL import Image, ImageDraw, ImageFont
    w, h = 384, 216
    out = Image.new('RGB', (3*w, (h+26)*math.ceil(len(images)/3)), '#172333')
    draw = ImageDraw.Draw(out)
    font = ImageFont.load_default(size=16)
    for i, (label, image) in enumerate(images):
        x, y = (i % 3)*w, (i//3)*(h+26)
        out.paste(image, (x, y))
        draw.text((x+8, y+h+4), label, '#dcecff', font=font)
    with Path(dest).open('xb') as handle:
        out.save(handle, 'JPEG', quality=93)


def board(job):
    import av
    images, result = [], []
    rows = job['frames']
    with av.open(job['media']) as c:
        c.streams.video[0].thread_count = 2
        for row, (frame, pts) in zip(rows, video_frames(c, [s['source'] for s in rows]), strict=True):
            label = f"{row['id']}   {pts:.3f} s   ->   {row['at']:.3f} s"
            images.append((label, frame.reformat(width=384,height=216,format='rgb24').to_image()))
            result.append(dict(row, pts=round(pts, 6)))
    for i in range(0, len(images), 18):
        sheet(images[i:i+18], Path(job['dir'])/f'source-{1+i//18}.jpg')
    return result


RATE = 48000


def audio_spans(file, spans):
    """Read the source clock independently of the video stream's seek/keyframes."""
    import av
    import numpy as np
    with av.open(file) as c:
        origin = start_seconds(c)
        for s in spans:
            begin = origin+s['start']
            c.seek(max(0, int((begin-.45)*1e6)), backward=True)
            conv = av.AudioResampler(format='fltp', layout='stereo', rate=RATE)
            n = round((s['end']-s['start'])*RATE)
            data = np.empty((n, 2), dtype='<f4')
            cursor = None
            for frame in c.decode(audio=0):
                if frame.time is None:
                    raise ValueError('录播缺音频 PTS')
                if frame.time < begin-.35:
                    continue
                for block in conv.resample(frame):
                    pos = round((block.time-begin)*RATE)
                    # FLV/matroska timestamps are quantised. Keep contiguous PCM on that same clock.
                    if cursor is None:
                        if pos > 0:
                            raise ValueError(f"留段开头没有音频 {s['start']}")
                        cursor = pos
                    elif abs(cursor-pos) > .004*RATE:
                        raise ValueError(f'录播音频不连续 {frame.time:.3f}s')
                    stop = cursor+block.samples
                    a, b = max(cursor, 0), min(stop, n)
                    if a < b:
                        data[a:b] = block.to_ndarray().T[a-cursor:b-cursor]
                    cursor = stop
                if cursor is not None and cursor >= n:
                    break
            if cursor is None or cursor < n or not np.isfinite(data).all():
                raise ValueError(f"留段末尾音频不完整 {s['end']}")
            yield data


def lossless_video(out, fps, codecs, width=1920, height=1080):
    """Lossless YUV staging only. The delivery encoder is chosen separately."""
    codec = 'libx264' if 'libx264' in codecs else 'ffv1'
    video = out.add_stream(codec, rate=fps)
    video.width, video.height, video.pix_fmt = width, height, 'yuv420p'
    video.thread_count = 2
    if codec == 'libx264':
        # QP 0 is lossless in x264. Avoid B-frame delay in the interleaved PCM plate.
        video.options = {'qp': '0', 'preset': 'ultrafast', 'tune': 'zerolatency'}
    return video


def conform(job):
    """A short lossless staging stream. Round cumulative frames, never each cut independently."""
    import av
    import numpy as np
    spans, fps = job['spans'], job['fps']
    times = []
    for s in spans:
        for n in range(round(s['at']*fps), round(s['until']*fps)):
            times.append(s['start']+max(0, n/fps-s['at']))
    pcm = []
    for i, samples in enumerate(audio_spans(job['media'], spans)):
        for head, seconds in ((True, .012 if i else .024), (False, .014 if i<len(spans)-1 else .08)):
            size = round(seconds*RATE)
            ramp = np.sin(np.linspace(0, math.pi/2, size))**2
            if head:
                samples[:size] *= ramp[:, None]
            else:
                samples[-size:] *= ramp[::-1, None]
        pcm.append(samples)
    audio = np.concatenate(pcm)
    if len(audio) != round(spans[-1]['until']*RATE):
        raise ValueError('音频长度与时间轴不符')
    pts = []
    dest = Path(job['plate'])
    with av.open(job['media']) as src, dest.open('xb') as fd, av.open(fd, 'w', format='matroska') as out:
        sv = src.streams.video[0]
        origin = start_seconds(src)
        sv.thread_count = 2
        video = lossless_video(out, fps, av.codecs_available)
        voice = out.add_stream('pcm_f32le', rate=RATE)
        voice.layout = 'stereo'
        audio_cursor = 0
        for n, (img, actual) in enumerate(video_frames(src, times)):
            if abs(img.width/img.height-16/9) > .01:
                raise ValueError('需单独编排非横屏 16:9 画面')
            pts.append(round(actual, 6))
            # A selected frame can be reused across a low-fps gap. Do not change its original PTS.
            picture = img.reformat(width=1920, height=1080, format='yuv420p')
            original = picture.pts, picture.time_base
            picture.time_base, picture.pts = Fraction(1, fps), n
            out.mux(video.encode(picture))
            if picture is img:
                picture.time_base, picture.pts = original[1], original[0]
            end = len(audio) if n == len(times)-1 else round((n+1)*RATE/fps)
            chunk = av.AudioFrame.from_ndarray(audio[audio_cursor:end].reshape(1, -1), format='flt', layout='stereo')
            chunk.sample_rate, chunk.time_base, chunk.pts = RATE, Fraction(1, RATE), audio_cursor
            out.mux(voice.encode(chunk))
            audio_cursor = end
        out.mux(video.encode(None))
        out.mux(voice.encode(None))
    return dict(frameCount=len(pts), sourcePts=pts, clock='elapsed_since_container_start', formatOriginSeconds=origin,
                maxSourceFrameSkewMs=max(
        abs(t-p)*1000 for t,p in zip(times,pts,strict=True)))


if __name__ == '__main__':
    from rich_verify import audit
    try:
        request = json.load(sys.stdin)
        response = {'frames': board, 'conform': conform, 'audit': audit}[sys.argv[1]](request)
        print(json.dumps(response, ensure_ascii=False, allow_nan=False))
    except Exception as error:
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
