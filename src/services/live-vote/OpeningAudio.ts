import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

/** Only a matching local recorder file. Never accept a URL, a command or a filter from tool arguments. */
export async function readOpeningLevels(subtitle: string, signal: AbortSignal): Promise<number[]> {
  signal.throwIfAborted();
  if (!isAbsolute(subtitle) || !/\.srt$/iu.test(subtitle)) return [];
  const file = subtitle.replace(/(?:\.live|\.speaker)?\.srt$/iu, '.flv');
  if (!(await lstat(file).catch(() => undefined))?.isFile()) return [];
  signal.throwIfAborted();
  return new Promise(resolve => {
    const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-f', 'flv', '-i', file,
      '-map', '0:a:0', '-t', '600', '-af', 'aresample=8000:async=1:first_pts=0,highpass=f=160,lowpass=f=3400,pan=mono|c0<c0+c1',
      '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, signal });
    const levels: number[] = [];
    let rest = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      const data = Buffer.concat([rest, chunk]);
      let offset = 0;
      while (offset + 1600 <= data.length && levels.length < 6000) {
        let energy = 0;
        for (let i = 0; i < 800; i++, offset += 2) energy += data.readInt16LE(offset) ** 2;
        levels.push(Math.max(-100, 10 * Math.log10(energy / (800 * 32768 ** 2))));
      }
      rest = levels.length < 6000 ? data.subarray(offset) : Buffer.alloc(0);
    });
    child.on('error', () => resolve([]));
    child.on('close', code => resolve(code === 0 ? levels : []));
  });
}
