import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

type Parts = { video: string; audio: string; separateMix: boolean };
type Run = (args: string[], options: Record<string, unknown>) => Promise<unknown>;

/** Keep the primary clip at input zero. Only include the asset streams used
 * in this pass, assigning new indices in the same order as the catalog. */
export function passInputs(graph: string, assets: string[]) {
    if (assets.length % 2 || assets.some((value, i) => i % 2 === 0 && value !== '-i')) throw new Error('Invalid creative inputs');
    const args: string[] = [], indices = new Map<number, number>();
    const filter = graph.replace(/\[(\d+):([av]):0\]/g, (match, number, stream) => {
        const i = Number(number);
        if (!i) return match;
        if (i > assets.length / 2) throw new Error('Unbound creative input');
        if (!indices.has(i)) {
            args.push('-i', assets[i * 2 - 1]);
            indices.set(i, args.length / 2);
        }
        return '[' + indices.get(i) + ':' + stream + ':0]';
    });
    return { filter, args };
}

/** A complex video graph can drain a short sound input before the voice
 * sidechain is ready. Render the mixed track independently to lossless PCM.
 * Long graphs go through a file to stay below the Windows command-line limit. */
export async function renderFilterGraph(run: Run, inputOptions: string[], source: string, assets: string[], parts: Parts | string,
    encoding: string[], output: string, options: Record<string, unknown>) {
    const created: string[] = [];
    const tmp = (ext: string) => path.join(path.dirname(output), '.clip-' + randomUUID() + ext);
    const filterArgs = (graph: string, inputs: string[]) => {
        if (graph.length + inputs.join(' ').length + output.length < 24000) return ['-filter_complex', graph];
        const file = tmp('.ffgraph');
        fs.writeFileSync(file, graph, { flag: 'wx' });
        created.push(file);
        return ['-filter_complex_script', file];
    };
    const input = ['-y', ...inputOptions, '-i', source];
    try {
        let audio = '[sub_a]', filter: string;
        if (typeof parts === 'string') filter = parts;
        else if (!parts.separateMix) {
            filter = parts.video + ';' + parts.audio;
            input.push(...assets);
        } else {
            const mix = tmp('.wav'), audioPass = passInputs(parts.audio, assets), videoPass = passInputs(parts.video, assets);
            const tracks = ['-n', '-i', source, ...audioPass.args];
            created.push(mix);
            await run([...tracks, ...filterArgs(audioPass.filter, tracks), '-map', '[sub_a]', '-vn', '-ar', '48000',
                '-ac', '2', '-c:a', 'pcm_f32le', '-rf64', 'auto', mix], { ...options, progressSeconds: undefined });
            filter = videoPass.filter;
            input.push(...videoPass.args, '-i', mix);
            audio = (1 + videoPass.args.length / 2) + ':a:0';
        }
        await run([...input, ...filterArgs(filter, input), '-map', '[vout]', '-map', audio,
            ...encoding, '-movflags', '+faststart', output], options);
    } finally {
        for (const file of created) fs.rmSync(file, { force: true });
    }
}
