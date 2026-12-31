import * as path from 'node:path';
import { createRequire } from 'node:module';

const localRequire = createRequire(path.resolve(process.env.DANMAKU_PROJECT_ROOT || '.', 'package.json'));
const { recordingEventFor, eventGoodnightGate } = localRequire('./src/core/media/RecordingEvent.ts');
type Data = Record<string, any>;

/** Generate the internal gameplay evidence once. Never enable public summaries or comics here. */
export async function prepareEventGoodnight(config: Data, source: Data, now = Date.now(),
    load = () => localRequire('./src/scripts/workflow-runtime').loadWorkflow('clipping/ownCampaign'),
    prepare = (options: Data) => localRequire('./src/scripts/live_content_preparation').prepareCampaignContentSummary(options)
): Promise<boolean> {
    const event = recordingEventFor(config, source.roomId, source.mediaPath, now);
    const clipConfig = eventGoodnightGate(event, source.roomId);
    if (!clipConfig || !source.srtPath || !source.xmlPath) return false;
    try {
        const decision = await load().ensureCampaignContent(clipConfig, source, {
            prepare: async () => Object.assign(source, await prepare({ ...source, config, clipConfig }))
        });
        console.log(`[活动晚安] ${event.campaignId} room=${source.roomId}: ${decision.reason}`);
        return decision.allowed;
    } catch (error) {
        console.warn(`[活动晚安] ${event.campaignId} 未确认实际游玩，跳过晚安: ${String(error)}`);
        return false;
    }
}
