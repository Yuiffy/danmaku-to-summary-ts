/** Recorder fMP4 profile: one run per track, inline sample sizes, adjacent moof/mdat pairs. */
type Read = (offset: number, length: number) => Promise<Buffer>;

function boxes(data: Buffer, type: string) {
  const matches: Buffer[] = [];
  for (let pos = 0; pos + 8 <= data.length;) {
    const length = data.readUInt32BE(pos);
    if (length < 8 || length > data.length - pos) break;
    if (data.toString('latin1', pos + 4, pos + 8) === type) matches.push(data.subarray(pos + 8, pos + length));
    pos += length;
  }
  return matches;
}

function child(data: Buffer, type: string) {
  const items = boxes(data, type);
  if (items.length !== 1) throw new Error('Missing or duplicate MP4 box');
  return items[0];
}

function trackScales(movie: Buffer) {
  const scales = new Map<number, number>();
  for (const track of boxes(movie, 'trak')) {
    const media = child(track, 'mdia'), header = child(track, 'tkhd'), clock = child(media, 'mdhd');
    if (header[0] > 1 || clock[0] > 1 || !['vide', 'soun'].includes(child(media, 'hdlr').toString('latin1', 8, 12))) continue;
    const id = header.readUInt32BE(header[0] ? 20 : 12), scale = clock.readUInt32BE(clock[0] ? 20 : 12);
    if (!id || !scale || scales.has(id)) throw new Error('Invalid MP4 track');
    scales.set(id, scale);
  }
  return scales;
}

function trackRun(track: Buffer) {
  const header = child(track, 'tfhd'), time = child(track, 'tfdt'), run = child(track, 'trun');
  const id = header.readUInt32BE(4), flags = header.readUIntBE(1, 3), fields = run.readUIntBE(1, 3);
  const start = time[0] ? Number(time.readBigUInt64BE(4)) : time.readUInt32BE(4);
  const count = run.readUInt32BE(4);
  if (time[0] > 1 || !Number.isSafeInteger(start) || !count || count > 16384 || !(fields & 0x200)) return;
  const defaults = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
  const duration = flags & 8 ? header.readUInt32BE(defaults) : 0;
  let pos = 8 + (fields & 1 ? 4 : 0) + (fields & 4 ? 4 : 0);
  let end = start, bytes = 0;
  for (let i = 0; i < count; i++) {
    const ticks = fields & 0x100 ? run.readUInt32BE(pos) : duration;
    if (!ticks) return;
    end += ticks;
    if (fields & 0x100) pos += 4;
    bytes += run.readUInt32BE(pos);
    pos += 4 + (fields & 0x400 ? 4 : 0) + (fields & 0x800 ? 4 : 0);
  }
  if (pos === run.length && Number.isSafeInteger(end) && bytes) return { id, start, end, bytes };
  return undefined;
}

function fragment(data: Buffer, available: number) {
  // Only the headers need to be buffered. Check that the payload itself is present on disk.
  const length = data.readUInt32BE();
  if (length < 8 || length + 8 > data.length || data.toString('latin1', 4, 8) !== 'moof' ||
      data.toString('latin1', length + 4, length + 8) !== 'mdat') return;
  const payload = data.readUInt32BE(length);
  if (payload < 9 || length + payload > available) return;
  const body = data.subarray(8, length), sequence = child(body, 'mfhd').readUInt32BE(4);
  const tracks = new Map<number, { start: number; end: number }>();
  let bytes = 0;
  for (const traf of boxes(body, 'traf')) {
    const run = trackRun(traf);
    if (!run || tracks.has(run.id)) return;
    tracks.set(run.id, run);
    bytes += run.bytes;
  }
  if (bytes === payload - 8) return { tracks, sequence };
  return undefined;
}

/** mvhd can be zero. Subtract each track's first decode timestamp, which can be hours into the broadcast. */
export async function fragmentSeconds(read: Read, size: number, movieOffset: number, movieLength: number) {
  if (movieLength > 65536) return;
  const head = await read(movieOffset, movieLength + 8192);
  const movie = head.subarray(0, movieLength);
  if (!boxes(movie, 'mvex').length) return;
  const scales = trackScales(movie), firstOffset = movieOffset + movieLength;
  const first = fragment(head.subarray(movieLength), size - firstOffset);
  if (!first || !scales.size) return;
  let tail = Buffer.alloc(0);
  for (const limit of [256 * 1024, 1024 * 1024]) {
    const offset = Math.max(firstOffset, size - limit);
    tail = Buffer.concat([await read(offset, size - offset - tail.length), tail]);
    let pos = tail.length;
    for (let tries = 0; tries < 32 && pos > 0; tries++) {
      pos = tail.lastIndexOf('moof', pos - 1) - 4;
      if (pos < 0) break;
      try {
        const last = fragment(tail.subarray(pos), tail.length - pos);
        if (!last || last.sequence < first.sequence || (last.sequence === first.sequence && offset + pos !== firstOffset)) continue;
        let seconds = 0;
        for (const [id, scale] of scales) {
          const start = first.tracks.get(id), end = last.tracks.get(id);
          if (!start || !end || end.start < start.start) return;
          seconds = Math.max(seconds, (end.end - start.start) / scale);
        }
        return seconds;
      } catch { /* Not a fragment boundary inside this bounded tail. */ }
    }
    if (offset === firstOffset) break;
  }
  return undefined;
}
