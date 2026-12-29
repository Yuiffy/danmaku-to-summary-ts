import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { EventWindow } from '../../core/media/RecordingEvent';

const localRequire = createRequire(path.resolve(process.env.DANMAKU_PROJECT_ROOT || '.', 'package.json'));
const { recordingEventWindows, recordingEventFor } = localRequire('./src/core/media/RecordingEvent.ts');
const { resolveStreamerRegistry, findHostStreamerId, resolvePlannedRoster, normalizeLabel } =
    localRequire('./src/scripts/asr/speaker_roster_resolver');
type Data = Record<string, any>;

/** Keep non-participant references in competition. The event is never a closed set. */
function loadReferences(event: EventWindow, ids: string[], registry: Data, excluded: Set<string>): Data[] {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(event.speakerReferenceManifest!), 'utf8'));
    if (!Array.isArray(manifest) || !manifest.length) throw new Error('活动声纹清单为空');
    const rows = manifest.filter(row => !excluded.has(row.role_id));
    const paths = new Set<string>();
    for (const row of rows) {
        const file = path.resolve(row.audio_path);
        if (!ids.includes(row.role_id) || row.speaker !== registry[row.role_id].displayName
            || paths.has(file) || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== row.sha256) {
            throw new Error(`活动声纹身份、重复或文件校验失败: ${file}`);
        }
        paths.add(file);
    }
    for (const id of ids) {
        const group = rows.filter(entry => entry.role_id === id);
        if (!group.length) throw new Error(`活动声纹缺少 ${id}`);
        if (group.some(row => row.preserve_exemplars === true) &&
            (group.length < 2 || group.length > 24 || group.some(row => row.max_chunks !== 1))) {
            throw new Error(`活动逐条声纹要求每人 2 至 24 个单片段样本: ${id}`);
        }
    }
    return rows;
}

export function eventSpeakerPlan(config: Data, event: EventWindow, roomId: string) {
    const registry = resolveStreamerRegistry(config);
    const hosts = event.roomIds.map(room => findHostStreamerId(room, registry));
    if (!event.roomIds.includes(roomId) || event.excludedSpeakerRoomIds?.includes(roomId)
        || hosts.some(id => !id) || new Set(hosts).size !== hosts.length) {
        throw new Error(`活动房主无法唯一解析: ${event.campaignId}`);
    }
    const excluded = new Set<string>(hosts.filter((_, i) => event.excludedSpeakerRoomIds?.includes(event.roomIds[i])));
    const ids = hosts.filter(id => !excluded.has(id));
    const references = loadReferences(event, ids, registry, excluded);
    const asr = config.asr || {}, backend = asr.paraformer || {}, identity = asr.speaker_identity || {};
    const processing = asr.speaker_processing || {};
    // CAM++ counts all chunks with the same label toward its audited exemplar limit.
    // Suppress daily samples for absent hosts too, only within this event.
    const labels = new Set(hosts.flatMap(id => registry[id].speakerLabels.map(normalizeLabel)));
    const otherReferences = (backend.speaker_references || []).filter((row: Data) => !labels.has(normalizeLabel(row.speaker)));
    const scoped = { ...config, asr: { ...asr,
        speaker_processing: { ...processing, mode: processing.mode === 'off' ? 'off' : 'on' },
        speaker_identity: { ...identity, policy: 'row_verified', room_ids: [roomId] },
        paraformer: { ...backend, enable_speaker: true, spk_model: backend.spk_model || 'cam++',
            speaker_detection_mode: 'always',
            speaker_references: [...references, ...otherReferences] }
    } };
    const roster = resolvePlannedRoster({ roomId, participants: ids, constrainToRoster: false }, scoped);
    if (roster.referencePreparation.status !== 'ready') throw new Error('活动参与者声纹未就绪');
    return { config: scoped, referenceCount: references.length,
        request: { ...roster, mode: 'planned_roster', campaignId: event.campaignId } };
}

/** Apply per file, including reconnects. An earlier broadcast cannot consume a date reservation. */
export function recordingSpeakerRoute(config: Data, roomId: string | number, file: string,
    manualRequest: Data | null, now = Date.now()) {
    const event = recordingEventFor(config, roomId, file, now);
    if (!event?.speakerReferenceManifest || event.excludedSpeakerRoomIds?.includes(String(roomId))) {
        return { config, request: manualRequest, event: false };
    }
    try {
        const plan = eventSpeakerPlan(config, event, String(roomId));
        console.log(`[ASR] ${event.campaignId} room=${roomId} references=${plan.referenceCount}`);
        return { config: plan.config, request: { ...manualRequest, ...plan.request }, event: true };
    } catch (error) {
        console.warn(`[ASR] ${event.campaignId} 加载失败，保留日常识别: ${String(error)}`);
        return { config, request: manualRequest, event: false };
    }
}

export function inspectSpeakerEvents(config: Data, roomId?: string, now = Date.now()) {
    return recordingEventWindows(config).filter((event: EventWindow) => event.speakerReferenceManifest && now < event.processEnd)
        .flatMap((event: EventWindow) => event.roomIds.filter(room =>
            (!roomId || room === roomId) && !event.excludedSpeakerRoomIds?.includes(room)).map(room => {
            const plan = eventSpeakerPlan(config, event, room);
            return { id: event.campaignId, roomId: room, host: plan.request.hostStreamerId,
                startsAt: event.campaign.startsAt, endsAt: event.campaign.endsAt,
                processUntil: event.campaign.processUntil ?? event.campaign.endsAt,
                roster: plan.request.rosterStreamerIds, referenceCount: plan.referenceCount,
                status: plan.config.asr.speaker_processing.mode === 'off' ? 'disabled' : plan.request.referencePreparation.status };
        }));
}
