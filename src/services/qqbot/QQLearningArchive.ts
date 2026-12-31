import * as fs from 'fs/promises';
import * as path from 'path';
import { shanghaiDay } from '../bilibili/comment-replies/CommentPolicy';
import { qqDigest, qqLearningRequested, QQRequest } from './QQPolicy';

/** A local inbox for human review. Never follow links or copy signed QQ attachment URLs. */
export async function archiveQQLearning(root: string, appId: string, request: QQRequest,
  load: () => Promise<Buffer[]>): Promise<QQRequest['learningArchive']> {
  if (!qqLearningRequested(request)) return;
  if (!/^\d+$/u.test(appId) || !/^[a-f0-9]{64}$/u.test(request.key)) return 'failed';
  const day = path.join(root, 'data/runtime/qqbot/learning', appId, shanghaiDay(request.createdAt));
  let temporary: string | undefined;
  try {
    const images: Buffer[] = request.imageInput && !request.imageInput.invalid && !request.imageInput.videoFrames
      ? await load().catch(() => []) : [];
    const missingImage = !!(request.imageInput || request.missingImageQuote) && !images.length;
    const missingVideo = !!request.videoInput && !request.bilibiliInput?.url;
    const result = missingImage || missingVideo ? 'partial' : 'saved';
    await fs.mkdir(day, { recursive: true });
    temporary = await fs.mkdtemp(path.join(day, '.writing-'));
    const files: Array<{ file: string; sha256: string }> = [];
    for (const image of images) {
      const file = 'image-' + (files.length + 1) + '.png';
      await fs.writeFile(path.join(temporary, file), image);
      files.push({ file, sha256: qqDigest(image) });
    }
    const entry = { version: 1, status: 'pending', requestId: request.key, createdAt: request.createdAt,
      question: request.text, quote: request.quoteText, bilibili: request.bilibiliInput?.url,
      files, missingImage, missingVideo, result };
    await fs.writeFile(path.join(temporary, 'material.json'), JSON.stringify(entry, null, 2));
    await fs.rename(temporary, path.join(day, request.key));
    temporary = undefined;
    return result;
  } catch { return 'failed'; }
  finally { if (temporary) await fs.rm(temporary, { recursive: true, force: true }).catch(() => {}); }
}
