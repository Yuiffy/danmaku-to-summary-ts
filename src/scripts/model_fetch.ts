// Source-executed adapter used by the JavaScript workflow entry points.
const nativeFetch = require('node-fetch');
const { preferOpenAI } = require('../core/config/OpenAIFirst.ts');
const usage = require('../core/config/UsageJournal.ts');
const secretFile = require('node:path').resolve(__dirname, '../../config/secret.json');

module.exports = (flow?: string) => preferOpenAI(nativeFetch, secretFile, undefined,
  usage.metered(nativeFetch, secretFile, flow || require('./clipping/clipTelemetry.ts').activeUsageFlow));
module.exports.gemini = (model: string, data: unknown) =>
  usage.journal(secretFile, usage.scriptFlow(), 'gemini', model, 200, data);
