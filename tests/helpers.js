'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.resolve(__dirname, '..');

function copyItem(rel, destRoot) {
    const src = path.join(REPO, rel);
    if (!fs.existsSync(src)) return;
    const dest = path.join(destRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
}

/**
 * 把当前核心源码与指定官方插件复制到临时目录，模拟真实安装后的独立插件根。
 * 测试绝不读写仓库根的运行时配置/密钥。
 */
function createTempCore(opts = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'huhobot-test-'));
    for (const rel of ['main.js', 'config.js', 'manifest.json', 'LICENSE', 'lib', 'Markdown']) copyItem(rel, tmp);
    const addons = opts.addons === undefined ? ['huhobot-ai', 'huhobot-webui'] : opts.addons;
    for (const id of addons) {
        const rel = path.join('addons', id);
        if (!fs.existsSync(path.join(REPO, rel))) throw new Error('missing addon source ' + rel);
        copyItem(rel, tmp);
    }
    if (opts.config !== undefined) {
        fs.writeFileSync(path.join(tmp, 'config.json'), typeof opts.config === 'string' ? opts.config : JSON.stringify(opts.config, null, 2));
    }
    const logs = [];
    const fmt = (a) => a.map((x) => (x && x.stack) || (x && x.message) || String(x)).join(' ');
    const logger = {
        info: (...a) => logs.push('I ' + fmt(a)),
        warn: (...a) => logs.push('W ' + fmt(a)),
        error: (...a) => logs.push('E ' + fmt(a)),
        debug: (...a) => logs.push('D ' + fmt(a))
    };
    return { tmp, logs, logger, keyFile: path.join(tmp, 'master.key') };
}

/**
 * 加载临时核心。必须先设置进程级 HUHOBOT_MASTER_KEY_FILE，再 mock LLSE 全局。
 */
function loadTempCore(env, opts = {}) {
    process.env.HUHOBOT_MASTER_KEY_FILE = env.keyFile;
    const calls = { commands: [], broadcasts: [], listens: [], console: null };
    const cmdHandler = opts.commandHandler || ((cmd) => ({ success: true, output: 'ok:' + cmd }));
    global.logger = env.logger;
    global.mc = {
        listen: (name, fn) => { calls.listens.push({ name, fn }); return calls.listens.length; },
        removeListener: () => {},
        regConsoleCmd: (name, desc, cb) => { calls.console = { name, desc, cb }; return 'console-handle'; },
        runcmdEx: (cmd) => { calls.commands.push(cmd); return cmdHandler(cmd); },
        broadcast: (msg) => calls.broadcasts.push(msg)
    };
    global.ll = {
        exports: (fn, ns, name) => { global.__exportsMap = global.__exportsMap || {}; global.__exportsMap[ns + '.' + name] = fn; },
        onUnload: () => {}
    };
    const mainPath = path.join(env.tmp, 'main.js');
    delete require.cache[require.resolve(mainPath)];
    const mod = require(mainPath);
    const runtime = mod.__test.getRuntime();
    return { mod, runtime, calls };
}

function cleanupCore(env, loaded) {
    try { if (loaded && loaded.mod) loaded.mod.__test.stopRuntime(); } catch (e) { /* ignore */ }
    try { fs.rmSync(env.tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function walkFiles(dir, skipTop = []) {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (skipTop.includes(ent.name) && dir === path.dirname(path.join(dir, ent.name))) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkFiles(full, []));
        else out.push(full);
    }
    return out;
}

/** 递归扫描运行时数据（排除源码与 master.key），返回命中的敏感值。 */
function scanRuntimeForSecrets(baseDir, needles) {
    const skipDirs = new Set(['lib', 'addons', 'Markdown', 'node_modules', '.git']);
    const hits = [];
    function walk(dir, depth) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (depth === 0 && skipDirs.has(ent.name)) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== '.git') walk(full, depth + 1); continue; }
            if (ent.name === 'master.key') continue;
            const buf = fs.readFileSync(full);
            for (const needle of needles) {
                if (buf.includes(needle)) hits.push({ file: path.relative(baseDir, full), needle });
            }
        }
    }
    walk(baseDir, 0);
    return hits;
}

async function waitFor(fn, timeoutMs = 3000, interval = 20) {
    const start = Date.now();
    for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
        await new Promise((r) => setTimeout(r, interval));
    }
}

module.exports = { REPO, createTempCore, loadTempCore, cleanupCore, scanRuntimeForSecrets, waitFor };
