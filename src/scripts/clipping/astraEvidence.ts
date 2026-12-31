import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { FrameRead, VideoSource } from './astraVideo';
import type { Media } from './astraRequests';

type Data = Record<string, any>;
const sampleRate = 16000;
export function wavUrl(pcm: Buffer, start: number, end: number) {
    const audio = pcm.subarray(Math.round(start * sampleRate) * 2, Math.round(end * sampleRate) * 2);
    if (!audio.length || audio.length % 2) throw new Error('Incomplete native audio evidence');
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(audio.length + 36, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
    header.writeUInt32LE(audio.length, 40);
    return 'data:audio/wav;base64,' + Buffer.concat([header, audio]).toString('base64');
}

export function songEvidence(packet: Data, evidence: Data, cap: number): Media {
    let bytes = 0, seconds = 0;
    const urlFor = (file: string, hash: string, mime: string) => {
        bytes += statSync(file).size;
        if (bytes > 30 * 1024 * 1024) throw new Error('Song evidence byte budget exceeded');
        const data = readFileSync(file);
        if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error('Song media evidence changed');
        return 'data:' + mime + ';base64,' + data.toString('base64');
    };
    if (packet.audio.length !== evidence.audio.length) throw new Error('Missing independent song evidence');
    const audio = packet.audio.map((a: Data, i: number) => {
        const row = evidence.audio[i];
        const duration = a.end - a.start;
        seconds += duration;
        if (!(seconds <= cap && duration > 0) || row.start !== a.start || row.end !== a.end || row.index !== i + 1
            || a.mimeType !== 'audio/mpeg') throw new Error('Invalid song audio interval');
        return { url: urlFor(a.path, row.sha256, 'audio/mpeg'), seconds: duration };
    });
    const images = packet.frames.map((frame: Data) => urlFor(frame.path, frame.sha256, 'image/jpeg'));
    return { audio, images };
}

export type Capture = (args: string[], limit: number, batch: { index: number; total: number; spentMs: number }) => Promise<Buffer>;
export async function finalEvidence(artifact: Data, facts: Data, capture: Capture, focusTime?: number): Promise<VideoSource> {
    const path = artifact.output.mediaPath, duration = facts.duration;
    const batch = { index: 0, total: 2, spentMs: 0 };
    const args = ['-nostdin', '-loglevel', 'error', '-threads', '1'];
    const pcm = await capture([...args, '-i', path, '-t', String(duration + .25), '-map', '0:a:0',
        '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'],
        Math.ceil((duration + .5) * 32000), batch);
    const seconds = pcm.length / 32000;
    if (!seconds || pcm.length % 2 || Math.abs(seconds - duration) > .25) throw new Error('Rendered audio duration mismatch');
    const seam = focusTime ?? artifact.editorialTimeline?.pieces?.[1]?.outputStart;
    const focus = Number.isFinite(seam) && seam > 0 && seam < duration ? seam : duration / 2;
    return { duration: Math.min(duration, seconds), width: facts.videoWidth, height: facts.videoHeight, sourceFps: facts.sourceFps, focus,
        audio: (start, end) => wavUrl(pcm, start, end),
        async frames(read: FrameRead) {
            batch.index = 1;
            const { count, start, fps, width, height } = read;
            const size = width * height * 3;
            const filter = 'fps=' + fps + ':start_time=0:round=up,scale=' + width + ':' + height
                + ':force_original_aspect_ratio=decrease,pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2';
            const rgb = await capture([...args, '-ss', String(start), '-i', path, '-t', String(read.end - start),
                '-an', '-map', '0:v:0', '-vf', filter, '-frames:v', String(count), '-pix_fmt', 'rgb24',
                '-threads', '1', '-f', 'rawvideo', 'pipe:1'], size * count, batch);
            if (rgb.length !== size * count) throw new Error('Incomplete requested video interval');
            const result: string[] = [];
            const { default: sharp } = await import('sharp');
            for (let i = 0; i < count; i++) {
                const jpeg = await sharp(rgb.subarray(i * size, (i + 1) * size), { raw: { width, height, channels: 3 } })
                    .jpeg({ quality: 84 }).toBuffer();
                result.push('data:image/jpeg;base64,' + jpeg.toString('base64'));
            }
            return result;
        }
    };
}
