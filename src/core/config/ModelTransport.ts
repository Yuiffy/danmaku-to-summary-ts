import { metered } from './UsageJournal';
import type fetch from 'node-fetch';
import { findSecretsPath } from './ConfigLayers';
import { preferOpenAI } from './OpenAIFirst';
import { qqToolResponses } from './QQToolResponses';

export function modelTransport(transport: typeof fetch, flow: string, imageModel?: string) {
  const file = findSecretsPath();
  const send = metered(transport, file, flow, imageModel);
  return preferOpenAI(transport, file, imageModel, flow === 'qq-chat' ? qqToolResponses(send) : send);
}
