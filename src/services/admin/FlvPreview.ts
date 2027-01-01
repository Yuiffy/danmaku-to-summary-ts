import { open, FileHandle } from 'node:fs/promises';

export interface FlvStart { header: Buffer; offset: number; seconds: number }

async function block(handle: FileHandle, offset: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, offset);
  return buffer.subarray(0, bytesRead);
}

// Validate the tag trailer as well as the header before trusting a timestamp inside arbitrary compressed data.
function tag(data: Buffer, at: number) {
  if (at + 17 > data.length || ![8, 9, 18].includes(data[at]) || data.readUIntBE(at + 8, 3)) return;
  const size = data.readUIntBE(at + 1, 3), next = at + 15 + size;
  if (size < 2 || next > data.length || data.readUInt32BE(next - 4) !== 11 + size) return;
  const ms = data.readUIntBE(at + 4, 3) + data[at + 7] * 0x1000000;
  return { next, ms, type: data[at], codec: data[at + 11], packet: data[at + 12] };
}

function sample(data: Buffer) {
  for (let pos = 0; pos + 34 <= data.length; pos++) {
    if (data[pos] !== 9 && data[pos] !== 8) continue;
    const first = tag(data, pos);
    if (!first || !first.ms || first.packet !== 1) continue;
    const second = tag(data, first.next);
    if (second && Math.abs(second.ms - first.ms) < 1000) return { pos, ms: first.ms };
  }
  return undefined;
}

/** Locate a short, contiguous AVC/AAC FLV input for FFmpeg. Unsupported layouts use the normal demuxer. */
export async function findFlvStart(file: string, size: number, seconds: number): Promise<FlvStart | undefined> {
  if (size < 32 * 1024 * 1024 || seconds < 10) return;
  const handle = await open(file, 'r');
  try {
    const head = await block(handle, 0, 1024 * 1024);
    if (head.length < 13 || head.toString('ascii', 0, 3) !== 'FLV' || head.readUInt32BE(5) !== 9) return;
    const headers = [head.subarray(0, 13)];
    let video = false, audio = false;
    for (let pos = 13; pos < head.length;) {
      const item = tag(head, pos);
      if (!item || item.ms) return;
      if (item.type !== 18) {
        if (item.packet !== 0) return;
        if (item.type === 9 && item.codec === 0x17) video = true;
        else if (item.type === 8 && item.codec >> 4 === 10) audio = true;
        else return;
        headers.push(head.subarray(pos, item.next));
      }
      pos = item.next;
      if (video && audio) {
        const first = tag(head, pos);
        if (!first || first.ms !== 0 || first.packet !== 1) return;
        break;
      }
    }
    if (!video || !audio) return;
    const target = seconds * 1000;
    let low = 0, high = size, lowMs = 0, highMs = Infinity;
    // Leave several seconds before the target so the final sequential read includes a keyframe.
    for (let i = 0; i < 24 && high - low > 512 * 1024; i++) {
      const mid = Math.floor((low + high) / 2);
      // A sample can land inside a large IDR frame. Widen just that read.
      const point = sample(await block(handle, mid, 256 * 1024)) ?? sample(await block(handle, mid, 2 * 1024 * 1024));
      if (point && mid + point.pos >= high) break;
      if (!point || point.ms < lowMs || point.ms > highMs) return;
      if (point.ms < target - 5000) { low = mid + point.pos; lowMs = point.ms; }
      else { high = mid; highMs = point.ms; }
    }
    if (!low || target - lowMs > 12000) return;
    const data = await block(handle, low, 12 * 1024 * 1024);
    let found: FlvStart | undefined;
    for (let pos = 0; pos < data.length;) {
      const item = tag(data, pos);
      if (!item || item.ms < lowMs - 1000) return;
      if (item.ms > target) return found;
      if (item.type === 9 && item.codec === 0x17 && item.packet === 1) {
        found = { header: Buffer.concat(headers), offset: low + pos, seconds: item.ms / 1000 };
      }
      pos = item.next;
    }
    return undefined;
  } finally { await handle.close(); }
}
