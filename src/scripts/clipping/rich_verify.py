"""Decode both deliverables and measure the voice against each original interval."""
from pathlib import Path
import hashlib
import math

SR = 16000


def alignment(source, rendered, start, end):
    """Normalised cross correlation with an independent +/-125ms lag search."""
    import numpy as np
    from scipy.signal import correlate
    a, b = round(start*SR), round(end*SR)
    # Leave a real search margin on both sides. A window beginning at 45ms
    # must still detect a 60ms delay instead of picking a spurious local peak.
    radius = SR//8
    low, high = a-radius, b+radius
    x = np.pad(source[max(0,low):min(len(source),high)].astype('d'),
               (max(0,-low), max(0,high-len(source))))
    y = rendered[a:b].astype('d')
    n = len(y)
    if n < SR*.1 or len(x) < n:
        raise ValueError('留段内原声样本不足')
    y -= y.mean()
    def rolling(values):
        c = np.r_[0., values.cumsum()]
        return c[n:]-c[:-n]
    energy = np.maximum(0, rolling(x*x)-rolling(x)**2/n)
    corr = correlate(x, y, mode='valid', method='fft')/np.sqrt(np.maximum(1e-18, energy*np.dot(y,y)))
    index = int(np.argmax(corr))
    return dict(offsetMs=round((index+low-a)*1000/SR,4),corr=round(float(corr[index]),7))


def voice_windows(spans, effects, originals, mix):
    import numpy as np
    from scipy.signal import resample_poly
    windows, seams, issues = [], [], []
    for i, (s, audio) in enumerate(zip(spans, originals, strict=True)):
        ref = resample_poly(audio.mean(axis=1, dtype='d'), 1, 3)
        clip = mix[round(s['at']*SR):round(s['until']*SR)]
        left, right = s['at']+.045, s['until']-.09
        gaps = []
        for fx in sorted(effects, key=lambda x:x['start']):
            if fx['end']+.06 <= left or fx['start']-.06 >= right:
                continue
            if fx['start']-.06 > left:
                gaps.append((left, fx['start']-.06))
            left = max(left, fx['end']+.06)
        if left < right:
            gaps.append((left,right))
        a,b = max(gaps, key=lambda x:x[1]-x[0], default=(0,0))
        if b-a < .14:
            # Do not claim a silent or fully masked segment has been verified.
            a,b = s['at']+.04, s['until']-.08
        row = alignment(ref, clip, a-s['at'], b-s['at'])
        if abs(row['offsetMs'])>40 or row['corr']<.8:
            issues.append(f"留段 {i+1} 原声不匹配 {row}")
        windows.append(dict(at=round(a,6), source=round(s['start']+a-s['at'],6), span=round(b-a,6), **row))
        if i:
            n = round(s['at']*SR)
            joint = mix[n-32:n+32]
            jump = float(np.max(np.abs(np.diff(joint))))
            peak = float(np.max(np.abs(joint)))
            flagged = jump>.15 or peak>.86
            seams.append(dict(at=s['at'],peak=peak,maxStep=jump,flagged=flagged))
            if flagged:
                issues.append(f"剪口 {i} ({s['at']}s) 峰值或跳变异常")
    return windows, seams, issues


def decode(file, duration, times, phone=False):
    import av
    import numpy as np
    frames, samples, pictures, warnings = 0, [], [], []
    digest = hashlib.sha256()
    with av.open(file) as c:
        video, audio = c.streams.video[0], c.streams.audio[0]
        video.thread_count = 2
        video.codec_context.options = {'err_detect':'explode'}
        audio.codec_context.options = {'err_detect':'explode'}
        last = None
        for packet in c.demux(video,audio):
            if packet.stream.type == 'audio' and packet.size:
                digest.update(bytes(packet))
            for frame in packet.decode():
                if frame.is_corrupt or frame.pts is None:
                    raise ValueError(f'坏帧或缺时间戳 {file}')
                if isinstance(frame,av.AudioFrame):
                    if not samples and abs(frame.time)>.04:
                        raise ValueError(f'音轨起点偏移 {frame.time}s')
                    if frame.format.name!='fltp':
                        raise ValueError('请使用 AAC 浮点解码音轨')
                    samples.append(frame.to_ndarray().mean(axis=0))
                    continue
                if last is None and abs(frame.time)>.04 or last is not None and not 0 < frame.time-last < .12:
                    raise ValueError(f'画面时间跳变 {frame.time}s')
                last=frame.time
                frames+=1
                while len(pictures)<len(times) and frame.time>=times[len(pictures)]-.0001:
                    image=frame.reformat(width=384,height=216,format='rgb24').to_image()
                    pictures.append(image)
                    if max(p[1] for p in image.getextrema()) < 12:
                        warnings.append(f'黑帧 {frame.time:.3f}s')
        fps = float(video.average_rate)
        if not frames or not samples or not fps or len(pictures)!=len(times):
            raise ValueError(f'帧数或音轨不完整 {file}')
        if video.height < (540 if phone else 1080) or abs(video.width/video.height-16/9)>.01:
            raise ValueError(f'交付尺寸不符 {file}')
        pcm = np.concatenate(samples)
        if not np.isfinite(pcm).all() or abs(pcm).max()>1.02:
            raise ValueError(f'音频削波或采样异常 {file}')
        vd, ad = last+1/fps, len(pcm)/audio.rate
        if max(abs(vd-ad),abs(ad-duration),abs(vd-duration))>.08 or abs(frames/fps-duration)>.08:
            raise ValueError(f'音画时长不匹配 {vd:.3f}/{ad:.3f} vs {duration:.3f}')
        summary = dict(frames=frames, fps=fps, size=[video.width,video.height], videoDuration=vd,
                       audioDuration=ad, audioSha256=digest.hexdigest(), warnings=warnings)
        return summary, pictures, pcm, audio.rate


def review_cuts(duration, spans):
    """Opening, both sides of each join and tail, on the delivered clock."""
    marks = [('opening', min(.05, duration/2))]
    for n, span in enumerate(spans[1:], 1):
        marks.extend([(f'out {n}', span['at']-.05), (f'in {n+1}', span['at']+.05)])
    return marks + [('tail', duration-.05)]


def audit(job):
    import numpy as np
    from scipy.signal import resample_poly
    from rich_media import audio_spans, sheet
    duration, spans = job['duration'], job['spans']
    cuts = review_cuts(duration, spans)
    times = sorted({t for _, t in cuts} | {f['at'] for f in job['frames']})
    hi, frames, pcm, rate = decode(job['master'],duration,times)
    lo, phone, _, _ = decode(job['phone'],duration,times,True)
    if hi['audioSha256'] != lo['audioSha256']:
        raise ValueError('手机与高清版音轨不同，请从正片复制音轨')
    mix = resample_poly(pcm, SR, rate)
    windows,seams,issues = voice_windows(spans, job['effects'], audio_spans(job['media'],spans), mix)
    issues.extend(hi['warnings']+lo['warnings'])
    errors=[]
    for t, a,b in zip(times,frames,phone,strict=True):
        diff=float(np.mean(abs(np.asarray(a,dtype='f')-np.asarray(b,dtype='f'))))
        errors.append(round(diff,3))
        if diff>18:
            issues.append(f'两版画面差异偏大 {t:.3f}s MAE={diff:.1f}')
    if job.get('sheet'):
        by_time = dict(zip(times,phone))
        sheet([(f"{f['id']}  {f['at']:.3f} s",by_time[f['at']]) for f in job['frames']], Path(job['sheet']))
    if job.get('cutSheet'):
        master_by_time = dict(zip(times, frames, strict=True))
        sheet([(f'{label}  {t:.3f} s', master_by_time[t]) for label, t in cuts], Path(job['cutSheet']))
    return dict(duration=duration, fullDecode='passed', sourceWindows=windows, seams=seams,
                seamsChecked=len(seams),seamsFlagged=sum(s['flagged'] for s in seams),issues=issues,
                master=hi,phone=lo,visualSamples=len(times),maxPhoneMAE=max(errors),manualReview='pending')
