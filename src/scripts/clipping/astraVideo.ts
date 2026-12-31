import type { AstraSession, Media } from './astraRequests';
const { audioReview, mediaMessage } = require('./astraRequests.ts') as import('./astraRequests').AstraRequests;

type Data = Record<string, any>;
export type FrameRead = { start: number; end: number; fps: number; width: number; height: number; count: number };
export type VideoSource = {
    duration: number; width: number; height: number; sourceFps?: number; focus: number;
    frames(read: FrameRead): Promise<string[]>;
    audio(start: number, end: number): string;
};

const id = 'final_clip';
const tools = [{ type: 'video_read', execution: 'client' }];
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const seconds = (t: number) => Math.round(t * 1000) / 1000;

function validCall(call: Data) {
    return call.execution === 'client' && call.video_id === id && typeof call.call_id === 'string' && !!call.call_id;
}
function planRead(call: Data, video: Pick<VideoSource, 'duration' | 'width' | 'height'>): FrameRead | undefined {
    const { start_seconds: start, end_seconds: end, modalities, frames } = call;
    const fps = frames?.fps;
    if (call.type !== 'video_read_call' || !validCall(call) || !number(start) || !number(end)
        || start < 0 || end > video.duration || end <= start || end - start > 12
        || !Array.isArray(modalities) || !modalities.includes('frames') || !modalities.includes('audio')
        || modalities.length !== 2 || !number(fps) || fps <= 0 || fps > 4) return;
    const count = Math.ceil((end - start) * fps - 1e-8);
    const width = frames.size?.width ?? Math.min(640, video.width);
    const height = frames.size?.height ?? Math.round(width * video.height / video.width);
    if (count < 1 || count > 12 || !Number.isInteger(width) || !Number.isInteger(height)
        || width < 32 || height < 32 || width * height > 960 * 540 || Math.max(width, height) > 960) return;
    return { start, end, fps, width, height, count };
}

function output(call: Data, result: Data) {
    return { type: call.type + '_output', call_id: call.call_id, execution: 'client', status: 'completed', output: result };
}
async function videoReview(session: AstraSession, prompt: string, media: Media, video: VideoSource, maxTokens: number, selective = false) {
    const length = Math.floor(Math.min(selective ? 4 : 6, video.duration) * 1000) / 1000;
    const start = Math.floor(Math.max(0, Math.min(video.duration - length, video.focus - length / 2)) * 1000) / 1000;
    const scale = Math.min((selective ? 480 : 640) / Math.max(video.width, video.height), 1);
    const size = [video.width, video.height].map(value => Math.max(32, 2 * Math.round(value * scale / 2)));
    const instructions = 'Use video_read with video_id final_clip. Request one simultaneous frames AND audio read, start_seconds='
        + start + ', end_seconds=' + seconds(start + length) + ', fps=2, width=' + size[0] + ', height=' + size[1]
        + '. This is a specific edit or key moment in a ' + video.duration + '-second clip. The review instructions will follow the tool output.';
    const fallback = (reason: string) => audioReview(session, prompt, media, maxTokens, reason);
    const input: Data[] = [{ role: 'user', content: [
        { type: 'input_video_reference', execution: 'client', video_id: id }, { type: 'input_text', text: instructions }
    ] }];
    const base = { tools, include: ['reasoning.encrypted_content'], input };
    for (let round = 0; round < 2; round++) {
        let response;
        try { response = await session.request({ ...base, tool_choice: 'required', max_output_tokens: 512 }); }
        catch (error) {
            if ((error as Data).unsupported) return fallback('video_read_unsupported');
            throw error;
        }
        const calls = response.output.filter((x: Data) => x.type?.endsWith('_call'));
        if (calls.length !== 1 || !validCall(calls[0])) return fallback('invalid_video_call');
        const [call] = calls;
        input.push(...response.output);
        if (call.type === 'video_metadata_call' && round === 0 && video.sourceFps) {
            input.push(output(call, { width: video.width, height: video.height, duration_seconds: video.duration,
                source_fps: video.sourceFps, has_audio: true }));
            continue;
        }
        const read = planRead(call, video);
        if (!read || (selective && (read.count > 8 || read.width > 480 || read.height > 480
            || Math.abs(read.start - start) > .001 || Math.abs(read.end - (start + length)) > .001))) {
            return fallback('video_read_outside_limits');
        }
        const images = await video.frames(read);
        if (images.length !== read.count || images.some(url => !url.startsWith('data:image/jpeg;base64,'))) throw new Error('Incomplete video evidence');
        input.push(output(call, {
            frames: images.map((image_url, i) => ({ timestamp_seconds: read.start + i / read.fps, image_url })),
            audio: { start_seconds: read.start, audio_url: video.audio(read.start, read.end) }
        }));
        const { message, counts } = mediaMessage(prompt + '\nThe video tool shows ONLY the requested interval. '
            + (selective ? 'Additional audio windows are in the listed order.' : 'The full audio, cover and ordered samples follow.'), media);
        input.push(message);
        const total = { inputImages: counts.inputImages + images.length, inputAudioFiles: counts.inputAudioFiles + 1,
            inputAudioSeconds: seconds(counts.inputAudioSeconds + read.end - read.start) };
        const final = await session.request({ ...base, tool_choice: 'none', max_output_tokens: maxTokens }, total);
        return session.finish(final, { method: 'video_read', read, ...total });
    }
    return fallback('video_read_unavailable');
}

export type VideoReview = typeof videoReview;
module.exports = { videoReview, planRead };
