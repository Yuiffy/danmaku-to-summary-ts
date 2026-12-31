import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectSpeakerEvents, recordingSpeakerRoute } from './recording_event';
import { currentSpeakerProcessing } from './speaker_load_policy';

test('event profiles use every view, preserve open-set comparisons and survive queued reconnects', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'event-references-'));
    const manifest = path.join(directory, 'manifest.json');
    const now = Date.parse('2026-05-07T01:00:00+08:00');
    const rooms = ['71', '72', '73', '74', '75', '76'];
    const original = { ...process.env };
    try {
        const rows = rooms.map(room => {
            const file = path.join(directory, room + '.wav');
            fs.writeFileSync(file, room);
            return { speaker: 'name' + room, role_id: 'role' + room, audio_path: file,
                sha256: createHash('sha256').update(room).digest('hex') };
        });
        fs.writeFileSync(manifest, JSON.stringify(rows));
        const registry = Object.fromEntries(rows.map((row, i) => [row.role_id, { displayName: row.speaker, roomIds: [rooms[i]] }]));
        const config = {
            ai: { streamerRegistry: registry },
            asr: { speaker_processing: { mode: 'auto' }, paraformer: {
                speaker_references: [{ speaker: 'other' }, { speaker: 'name71', max_chunks: 30 }] } },
            recordingEvents: [{ enabled: true, campaignId: 'example', roomIds: rooms, speakerReferenceManifest: manifest }],
            ownStreamClips: { campaigns: [{ id: 'example', enabled: true, roomIds: rooms.slice(1),
                startsAt: '2026-05-06T00:00:00+08:00', endsAt: '2026-05-07T06:00:00+08:00' }] }
        };
        process.env.ASR_CPU_FALLBACK = '1';
        process.env.WHISPER_QUEUE_FILE = path.join(directory, 'queue.json');
        fs.writeFileSync(process.env.WHISPER_QUEUE_FILE, JSON.stringify({ tasks: rooms.map(room => ({ status: 'pending', mediaPath: room })) }));
        expect(currentSpeakerProcessing(config).enabled).toBe(false);
        expect(inspectSpeakerEvents(config, undefined, now)).toHaveLength(6);
        for (const room of rooms) {
            for (const stamp of ['20260506-210000', '20260507-001000']) {
                const route = recordingSpeakerRoute(config, room, `录制-${room}-${stamp}-001-name.flv`, null, now);
                expect(route.event).toBe(true);
                expect(currentSpeakerProcessing(route.config).enabled).toBe(true);
                expect(route.config.asr.paraformer.speaker_references).toHaveLength(7);
                expect(route.config.asr.paraformer.speaker_references.at(-1)).toEqual({ speaker: 'other' });
                expect(route.config.asr.paraformer.speaker_detection_mode).toBe('always');
                expect(route.request).toMatchObject({ hostStreamerId: 'role' + room, constrainToRoster: false });
                expect(route.request?.plannedParticipantIds).toHaveLength(5);
            }
        }
        expect(config.asr.paraformer.speaker_references).toHaveLength(2);
        const reduced = { ...config, recordingEvents: [{ ...config.recordingEvents[0], excludedSpeakerRoomIds: ['71'] }] };
        const views = inspectSpeakerEvents(reduced, undefined, now);
        expect(views).toHaveLength(5);
        for (const view of views) {
            expect(view.roster).not.toContain('role71');
            expect(view.referenceCount).toBe(5);
        }
        const active = recordingSpeakerRoute(reduced, '72', '录制-72-20260506-210000-001-name.flv', null, now);
        expect(active.config.asr.paraformer.speaker_references.map((row: { speaker: string }) => row.speaker))
            .toEqual(['name72', 'name73', 'name74', 'name75', 'name76', 'other']);
        expect(recordingSpeakerRoute(reduced, '71', '录制-71-20260506-210000-001-name.flv', null, now).event).toBe(false);
        expect(config.asr.paraformer.speaker_references).toHaveLength(2);
        expect(recordingSpeakerRoute(config, '71', '录制-71-20260505-232200-001-before.flv', null, now).event).toBe(false);
        config.asr.speaker_processing.mode = 'off';
        expect(inspectSpeakerEvents(config, '71', now)[0].status).toBe('disabled');
        fs.writeFileSync(rows[5].audio_path, 'corrupt');
        expect(() => inspectSpeakerEvents(config, '71', now)).toThrow('文件校验失败');
    } finally {
        process.env = original;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
