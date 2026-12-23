"""Optional single-pass extraction for sparse, unindexed FLV timelines."""
import json
import sys
from pathlib import Path


def extract(media, targets):
    import av

    pending = iter(targets)
    target = next(pending, None)
    with av.open(media) as container:
        video, = container.streams.video
        if video.codec_context.name != "h264" or container.start_time is None:
            return
        video.thread_count = 1
        origin = container.start_time / av.time_base
        packets = []
        previous = None
        for packet in container.demux(video):
            if target is None:
                break
            if packet.dts is not None:
                if previous is not None and packet.dts < previous:
                    return
                previous = packet.dts
            if packet.is_keyframe or not packet.size:
                if packets and (not packet.size or packet.pts is None or
                                float(packet.pts * video.time_base) >= origin + target["time"]):
                    video.codec_context.flush_buffers()
                    for part in [*packets, None]:
                        for frame in video.codec_context.decode(part):
                            if frame.pts is None or frame.is_corrupt:
                                return
                            elapsed = float(frame.pts * video.time_base) - origin
                            while target["time"] <= elapsed + 0.000001:
                                if elapsed - target["time"] > 0.100001:
                                    return
                                path = Path(target["path"])
                                temp = path.with_suffix(".part.jpg")
                                image = frame.reformat(width=480, height=270, format="rgb24").to_image()
                                image.save(temp, quality=90)
                                temp.replace(path)
                                target = next(pending, None)
                                if target is None:
                                    return
                packets = []
            if packet.is_keyframe or packets:
                packets.append(packet)
            if len(packets) > 1200:
                return


if __name__ == "__main__":
    extract(sys.argv[1], json.loads(sys.stdin.buffer.read()))
