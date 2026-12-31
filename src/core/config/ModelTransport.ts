import { metered } from './UsageJournal';
import type fetch from 'node-fetch';
import { findSecretsPath } from './ConfigLayers';
import { preferOpenAI } from './OpenAIFirst';

export function modelTransport(transport: typeof fetch, flow: string, imageModel?: string) {
  const file = findSecretsPath();
  return preferOpenAI(transport, file, imageModel, metered(transport, file, flow, imageModel));
}
