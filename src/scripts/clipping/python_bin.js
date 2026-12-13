// 统一解析切片链路使用的 Python 解释器。
// 本机 PATH 上可能有多个 python，装依赖的往往不是第一个；这里允许用环境变量显式指定。
// 没有显式指定时按 PATH 顺序探测，跳过无法 import 依赖的沙箱/工具链解释器，
// 避免从工具自带 shell 启动的常驻进程把整条链路指向没有 requests 的 python。
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const OVERRIDE_KEYS = ['CLIP_PYTHON_PATH', 'PYTHON_PATH'];
const REQUIRED_MODULES = ['requests'];
const MAX_PROBES = 24;
const PROBE_TIMEOUT_MS = 20000;

let cached;

function envOverride() {
    for (const key of OVERRIDE_KEYS) {
        const value = String(process.env[key] || '').trim();
        if (value) return value;
    }
    return '';
}

function candidates() {
    const names = process.platform === 'win32' ? ['python.exe', 'python3.exe', 'python'] : ['python3', 'python'];
    const found = [];
    for (const entry of String(process.env.PATH || '').split(path.delimiter)) {
        const directory = entry.trim().replace(/^"|"$/gu, '');
        if (!directory) continue;
        for (const name of names) found.push(path.join(directory, name));
    }
    return [...new Set(found)];
}

function importsDependencies(executable) {
    try {
        return spawnSync(executable, ['-c', `import ${REQUIRED_MODULES.join(', ')}`], {
            windowsHide: true, stdio: 'ignore', timeout: PROBE_TIMEOUT_MS
        }).status === 0;
    } catch {
        return false;
    }
}

function resolvePythonBin(fallback = 'python') {
    const override = envOverride();
    if (override) return override;
    if (cached) return cached;
    let probed = 0;
    for (const candidate of candidates()) {
        if (!fs.existsSync(candidate)) continue;
        if (++probed > MAX_PROBES) break;
        if (importsDependencies(candidate)) {
            cached = candidate;
            return cached;
        }
    }
    // Nothing on PATH has the dependencies: keep the old behaviour so the caller
    // reports the real import error instead of a missing executable.
    cached = fallback;
    return cached;
}

module.exports = { resolvePythonBin, OVERRIDE_KEYS };
