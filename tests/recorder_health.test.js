'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { dailyRecorderHealth } = require('../src/scripts/recorder_health.ts');
const { isMonitorState, isWatchdogState } = require('../src/services/monitoring/recorderRuntimeState.ts');
const { runBalanceCheck } = require('../src/scripts/tuzi_balance_check');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recorder-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data/runtime');
  fs.mkdirSync(dir, { recursive: true });
  const put = (file, data) => fs.writeFileSync(path.join(dir, file), typeof data === 'string' ? data : JSON.stringify(data));
  const now = Date.now();
  const options = { enabled: true, roomIds: ['123'] };
  const checks = { isMonitorState, isWatchdogState, alive: pid => !!pid,
    readCookieSyncPlan: () => ({ changed: false }),
    probe: async () => ({ login: 'valid', uid: '42', refresh: 'not-needed' }) };
  const relay = { source: 'recorder', connected: true, at: new Date(now).toISOString(), readyRooms: 1, roomCount: 1,
    rooms: [{ roomId: '123', ownerUid: '10', connected: true }] };
  const guard = { version: 1, blocked: false, phase: 'healthy', attempts: [], notices: [], watchdogPid: 123,
    lastSeen: { pid: 456, observedAt: now }, heartbeatAt: now, cookieSync: { status: 'current', checkedAt: now } };
  put('recorder_watchdog.settings.json', { enabled: true, cookieSync: { enabled: true, recorderConfigPath: path.join(dir, 'recorder.json') } });
  put('recorder.json', { global: { Cookie: { Value: 'DedeUserID=42; SESSDATA=fixture-private' } } });
  put('recorder_watchdog.state.json', guard);
  put('recorder_log_monitor.json', { version: 1, cursorAt: now, cursorIds: [], incidents: {}, outbox: [] });
  put('live-vote.state.json', relay);
  const sent = [];
  const adapters = {
    config: { bilibili: { danmuRiskControl: options }, ai: { tuZiBalance: { stateFile: path.join(dir, 'low.json') } } },
    fetchBalance: async () => ({ data: { balance: 20 } }), readFailures: () => [],
    health: () => dailyRecorderHealth(root, options, checks, now),
    send: async (_, content) => { sent.push(content); return true; }
  };
  return { adapters, checks, guard, options, put, relay, sent };
}

test('daily health verifies sessions and individual rooms independently of the local relay', async t => {
  const { adapters, checks, relay, put } = fixture(t);
  const ok = await adapters.health();
  assert.match(ok, /巡检正常/);
  assert.match(ok, /弹幕就绪 1\/1 间，123 已连接/);
  assert.match(ok, /登录有效/);
  relay.rooms[0].connected = false;
  put('live-vote.state.json', relay);
  checks.probe = async () => ({ login: 'invalid', refresh: 'unavailable' });
  const failure = await adapters.health();
  assert.match(failure, /巡检有异常/);
  assert.match(failure, /0\/1 间，123 已断开/);
  assert.match(failure, /登录态已失效/);
  assert.doesNotMatch(failure, /fixture-private/);
});

test('daily report flags unreadable state, stale data and unavailable checks without leaking credentials', async t => {
  const { adapters, checks, relay, put } = fixture(t);
  put('recorder_watchdog.state.json', '\0\0');
  put('recorder_log_monitor.json', '{');
  put('live-vote.state.json', { ...relay, at: new Date(Date.now() - 3600000).toISOString() });
  checks.readCookieSyncPlan = () => { throw new Error('fixture-private'); };
  const report = await adapters.health();
  assert.match(report, /心跳失效/);
  assert.match(report, /状态失效/);
  assert.match(report, /连接状态未知/);
  assert.match(report, /登录态检查失败/);
  assert.doesNotMatch(report, /fixture-private|巡检正常|已连接/);
});

test('reading during a relay rewrite retries once, but a persistently bad snapshot stays unknown', async t => {
  const { adapters, relay, put } = fixture(t);
  put('live-vote.state.json', '');
  const reading = adapters.health();
  put('live-vote.state.json', relay);
  assert.match(await reading, /巡检正常/);
  put('live-vote.state.json', '{');
  assert.match(await adapters.health(), /连接状态未知/);
});

test('a pending rotation and outstanding incidents appear in the daily report, even on balance failure', async t => {
  const { adapters, checks, put, guard, sent } = fixture(t);
  checks.readCookieSyncPlan = () => ({ changed: true });
  put('recorder_watchdog.state.json', { ...guard, cookieSync: { status: 'waiting_for_idle' } });
  put('recorder_log_monitor.json', { version: 1, cursorAt: 1, cursorIds: [],
    incidents: { api: { kind: 'api', identity: 'abc', target: 'api', startedAt: 5, latestAt: 10 } },
    outbox: [{ id: '1', content: 'fixture-private' }] });
  adapters.fetchBalance = async () => { throw new Error('TLS fixture-private'); };
  const result = await runBalanceCheck({}, adapters);
  assert.equal(result.notified, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /等待空闲同步/);
  assert.match(sent[0], /1 项未恢复/);
  assert.match(sent[0], /1 条未送达/);
  assert.match(sent[0], /余额未知/);
  assert.match(sent[0], /反馈失败切片/);
  assert.doesNotMatch(sent[0], /fixture-private|余额不足/);
});

test('low-only checks never call the recorder and their cooldown does not suppress the daily report', async t => {
  const { adapters, sent } = fixture(t);
  let probes = 0;
  adapters.health = async () => { probes++; return '健康巡检'; };
  adapters.fetchBalance = async () => ({ quota: 1 });
  await runBalanceCheck({ lowOnly: true }, adapters);
  await runBalanceCheck({ lowOnly: true }, adapters);
  assert.equal(probes, 0);
  assert.equal(sent.length, 1);
  await runBalanceCheck({}, adapters);
  assert.equal(probes, 1);
  assert.match(sent[1], /健康巡检/);
  assert.doesNotMatch(sent[1], /余额不足/);
  adapters.fetchBalance = async () => { throw new Error('offline'); };
  await assert.rejects(runBalanceCheck({ lowOnly: true }, adapters), /offline/);
  assert.equal(probes, 1);
});

test('health and feedback lookup failures cannot prevent sending, and dry runs never send', async t => {
  const { adapters, sent } = fixture(t);
  adapters.health = async () => { throw new Error('fixture-private'); };
  adapters.readFailures = () => { throw new Error('fixture-private'); };
  adapters.fetchBalance = async () => ({ balance: null, quota: '' });
  await runBalanceCheck({ dryRun: true }, adapters);
  assert.equal(sent.length, 0);
  await runBalanceCheck({}, adapters);
  assert.match(sent[0], /巡检执行失败/);
  assert.match(sent[0], /无法读取反馈/);
  assert.match(sent[0], /余额未知/);
  assert.doesNotMatch(sent[0], /fixture-private/);
});
