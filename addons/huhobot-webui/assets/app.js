'use strict';

(function () {
    const S = { csrf: '', username: '', schemas: [], cfgId: 'core', redacted: null, fields: [], status: null, qrTimer: null, chat: [] };
    const $ = (id) => document.getElementById(id);

    function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
    function mk(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = String(text);
        return n;
    }
    function setMsg(id, cls, text) {
        const n = $(id);
        if (!n) return;
        n.className = 'msg' + (cls ? ' ' + cls : '');
        n.textContent = text || '';
    }
    function getPath(obj, path) {
        let cur = obj;
        for (const k of String(path).split('.')) {
            if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
            cur = cur[k];
        }
        return cur;
    }

    async function api(method, url, body) {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (method !== 'GET' && S.csrf) headers['X-CSRF-Token'] = S.csrf;
        let r;
        try {
            r = await fetch(url, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
        } catch (e) {
            return { ok: false, status: 0, data: { error: '无法连接服务器' } };
        }
        let data = {};
        try { data = await r.json(); } catch (e) { data = {}; }
        if (r.status === 401 && url !== '/api/login') showLogin('会话已失效，请重新登录');
        return { ok: r.ok, status: r.status, data };
    }

    function showAuth(which) {
        $('authView').classList.remove('hidden');
        $('appView').classList.add('hidden');
        $('loginForm').classList.toggle('hidden', which !== 'login');
        $('setupForm').classList.toggle('hidden', which !== 'setup');
    }
    function showLogin(msg) {
        S.csrf = '';
        S.username = '';
        stopQrPoll();
        showAuth('login');
        $('loginUser').value = '';
        $('loginPass').value = '';
        setMsg('loginMsg', msg ? 'err' : '', msg || '');
    }
    function showSetup() {
        S.csrf = '';
        showAuth('setup');
        $('setupToken').value = '';
        $('setupPass').value = '';
        $('setupPass2').value = '';
        setMsg('setupMsg', '', '');
    }

    async function init() {
        bindEvents();
        let st = {};
        try { st = await (await fetch('/api/setup-status', { credentials: 'same-origin' })).json(); } catch (e) { st = {}; }
        if (st.setupRequired || !st.hasPassword) showSetup();
        else showLogin('');
    }

    function bindEvents() {
        $('loginForm').addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const username = $('loginUser').value.trim();
            const password = $('loginPass').value;
            setMsg('loginMsg', '', '正在校验…');
            const r = await api('POST', '/api/login', { username, password });
            if (!r.ok) { setMsg('loginMsg', 'err', r.data.error || '登录失败'); return; }
            S.csrf = r.data.csrf || '';
            S.username = r.data.username || username;
            setMsg('loginMsg', '', '');
            await enterApp();
        });
        $('setupForm').addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const token = $('setupToken').value.trim();
            const username = $('setupUser').value.trim();
            const password = $('setupPass').value;
            if (password !== $('setupPass2').value) { setMsg('setupMsg', 'err', '两次输入的密码不一致'); return; }
            if (password.length < 8) { setMsg('setupMsg', 'err', '密码至少 8 位'); return; }
            setMsg('setupMsg', '', '正在设置…');
            const r = await api('POST', '/api/setup', { token, username, password });
            if (!r.ok) { setMsg('setupMsg', 'err', r.data.error || '设置失败'); return; }
            setMsg('loginMsg', 'done', r.data.message || '密码已设置，请登录');
            showAuth('login');
            $('loginUser').value = username;
            $('loginPass').value = '';
        });
        $('logoutBtn').addEventListener('click', async () => {
            await api('POST', '/api/logout', {});
            showLogin('已退出登录');
        });
        for (const btn of $('nav').querySelectorAll('button[data-page]')) {
            btn.addEventListener('click', () => gotoPage(btn.dataset.page));
        }
        $('saveCfgBtn').addEventListener('click', saveConfig);
        $('qrStartBtn').addEventListener('click', startQr);
        $('qrCancelBtn').addEventListener('click', cancelQr);
        $('centerSearchBtn').addEventListener('click', loadCenter);
        $('chatForm').addEventListener('submit', sendChat);
    }

    async function enterApp() {
        $('authView').classList.add('hidden');
        $('appView').classList.remove('hidden');
        $('whoami').textContent = '当前用户：' + S.username;
        await loadStatus();
        gotoPage('overview');
    }

    async function loadStatus() {
        const r = await api('GET', '/api/status');
        if (!r.ok) return;
        S.status = r.data;
        S.schemas = r.data.configSchemas || [];
        $('navAi').classList.toggle('hidden', !r.data.ai);
        renderOverview();
    }

    function gotoPage(page) {
        if (page === 'ai' && (!$('navAi') || $('navAi').classList.contains('hidden'))) page = 'overview';
        for (const btn of $('nav').querySelectorAll('button[data-page]')) btn.classList.toggle('active', btn.dataset.page === page);
        for (const sec of document.querySelectorAll('.page')) sec.classList.toggle('hidden', sec.id !== 'page-' + page);
        setMsg('globalMsg', '', '');
        if (page !== 'qr') stopQrPoll();
        if (page === 'config' && !S.schemas.length) loadStatus().then(() => renderConfigTabs());
        else if (page === 'config') renderConfigTabs();
        if (page === 'addons') loadAddons();
        if (page === 'ai') renderAi();
    }

    function renderOverview() {
        const box = $('overviewCards'); clear(box);
        const st = S.status || {};
        const ov = st.overview || {};
        const card = mk('div', 'card'); const dl = mk('dl', 'kv');
        const add = (k, v) => { dl.appendChild(mk('dt', '', k)); dl.appendChild(mk('dd', '', v)); };
        add('核心版本', 'v' + (ov.version || '?'));
        add('运行状态', ov.locked ? '安全存储已锁定：' + (ov.error || '') : '正常');
        add('QQ 凭据', ov.qq && ov.qq.configured ? '已配置' : '未配置');
        add('QQ 网关', ov.qq && ov.qq.ready ? '已就绪' : (ov.qq && ov.qq.connected ? '已连接（等待 READY）' : '未连接'));
        add('已加载插件', (ov.addons || []).length ? (ov.addons || []).join('、') : '（无）');
        if (st.ai) add('AI 插件', (st.ai.enabled ? '已启用，模型 ' + st.ai.model : '未启用') + (st.ai.error ? '（' + st.ai.error + '）' : ''));
        add('已注册配置', (S.schemas || []).map((s) => s.title).join('、') || '—');
        card.appendChild(dl); box.appendChild(card);
    }

    // ---- 配置 ----
    function renderConfigTabs() {
        const tabs = $('configTabs'); clear(tabs);
        for (const s of S.schemas) {
            const b = mk('button', s.id === (S.redacted && S.redacted.id || S.cfgId) ? 'active' : '', s.title);
            b.type = 'button';
            b.addEventListener('click', () => loadConfig(s.id));
            tabs.appendChild(b);
        }
        if (!S.redacted) {
            if (S.schemas.some((s) => s.id === S.cfgId)) loadConfig(S.cfgId);
            else if (S.schemas.length) loadConfig(S.schemas[0].id);
        }
    }

    async function loadConfig(id) {
        setMsg('cfgMsg', '', '');
        const r = await api('GET', '/api/config?id=' + encodeURIComponent(id));
        if (!r.ok) { setMsg('cfgMsg', 'err', r.data.error || '加载配置失败'); return; }
        S.cfgId = id; S.redacted = r.data.data; renderConfigTabs(); renderConfigForm();
    }

    function renderConfigForm() {
        const form = $('configForm'); clear(form);
        S.fields = [];
        const data = S.redacted;
        if (!data || !data.schema) return;
        const groups = new Map();
        for (const f of data.schema.fields) {
            if (f.hidden) continue;
            if (!groups.has(f.group)) groups.set(f.group, []);
            groups.get(f.group).push(f);
        }
        let idx = 0;
        for (const [group, fields] of groups.entries()) {
            const grp = mk('div', 'grp');
            grp.appendChild(mk('h3', '', group));
            for (const f of fields) {
                const id = 'fld_' + (idx++);
                const value = getPath(data.config, f.key);
                const isCheck = f.type === 'bool';
                const label = mk('label', isCheck ? 'check field' : 'field');
                let input;
                if (isCheck) {
                    input = mk('input'); input.type = 'checkbox'; input.checked = !!value;
                } else if (f.type === 'textarea' || f.type === 'json') {
                    input = mk('textarea'); input.value = f.type === 'json' ? (value === undefined ? JSON.stringify(f.default || [], null, 2) : JSON.stringify(value, null, 2)) : String(value === undefined ? '' : value);
                } else if (f.type === 'select') {
                    input = mk('select');
                    const opts = Array.isArray(f.options) && f.options.length ? f.options : [String(value === undefined ? '' : value)];
                    for (const o of opts) { const op = mk('option', '', o); op.value = o; input.appendChild(op); }
                    input.value = String(value === undefined ? (f.default || '') : value);
                } else {
                    input = mk('input');
                    if (f.type === 'number' || f.type === 'step') { input.type = 'number'; if (f.type === 'step') input.step = 'any'; }
                    else if (f.type === 'secret' || f.type === 'password') {
                        input.type = 'password'; input.autocomplete = 'new-password';
                        const configured = !!(data.secretStatus && data.secretStatus[f.key]);
                        input.placeholder = configured ? '已配置，留空保持不变' : '未配置';
                        input.value = '';
                    } else input.type = 'text';
                    if (isCheck) input.checked = !!value;
                    else if (!(f.type === 'secret' || f.type === 'password')) input.value = f.type === 'csv' && Array.isArray(value) ? value.join(', ') : String(value === undefined ? '' : value);
                }
                input.id = id;
                label.appendChild(mk('span', '', f.label || f.key));
                label.appendChild(input);
                grp.appendChild(label);
                if (f.description) grp.appendChild(mk('div', 'desc', f.description));
                S.fields.push({ key: f.key, type: f.type, id, field: f });
                if (!isCheck) grp.appendChild(mk('div', 'desc', f.key));
            }
            form.appendChild(grp);
        }
    }

    async function saveConfig() {
        if (!S.redacted) return;
        const patch = {};
        try {
            for (const item of S.fields) {
                const el = $(item.id);
                if (!el) continue;
                const t = item.type;
                if (t === 'bool') patch[item.key] = !!el.checked;
                else if (t === 'number' || t === 'step') {
                    if (String(el.value).trim() === '') continue;
                    const n = Number(el.value); if (!Number.isFinite(n)) throw new Error(item.key + ' 需要数字'); patch[item.key] = n;
                } else if (t === 'json') {
                    const raw = el.value.trim(); if (!raw) continue;
                    try { patch[item.key] = JSON.parse(raw); } catch (e) { throw new Error(item.key + ' 不是合法 JSON'); }
                } else if (t === 'secret' || t === 'password') {
                    const v = el.value;
                    if (v === '') continue;
                    patch[item.key] = v;
                } else if (t === 'csv') patch[item.key] = el.value;
                else patch[item.key] = el.value;
            }
        } catch (e) { setMsg('cfgMsg', 'err', e.message); return; }
        const btn = $('saveCfgBtn'); btn.disabled = true; setMsg('cfgMsg', '', '正在保存…');
        const r = await api('POST', '/api/config', { id: S.cfgId, patch });
        btn.disabled = false;
        if (!r.ok) { setMsg('cfgMsg', 'err', r.data.error || '保存失败'); return; }
        setMsg('cfgMsg', 'done', r.data.reloginRequired ? '已保存。凭据变更需重新登录。' : '已保存，正在热重载…');
        if (r.data.reloginRequired) { setTimeout(() => showLogin('凭据已更新，请重新登录'), 800); return; }
        if (S.cfgId === 'huhobot-webui' && !r.data.reloginRequired) {
            // 保存自身配置后服务会重载；稍后刷新状态并重新加载配置
            setTimeout(async () => { await loadStatus(); loadConfig(S.cfgId); }, 900);
        } else {
            setTimeout(async () => { await loadStatus(); if (S.redacted && S.cfgId) loadConfig(S.cfgId); }, 700);
        }
    }

    // ---- 扫码 ----
    function stopQrPoll() { if (S.qrTimer) { clearInterval(S.qrTimer); S.qrTimer = null; } }
    async function startQr() {
        stopQrPoll(); setMsg('globalMsg', '', '');
        $('qrState').textContent = '正在生成二维码…';
        $('qrBox').classList.add('hidden');
        const r = await api('POST', '/api/qr/start', {});
        if (!r.ok || !r.data.ok) { $('qrState').textContent = '生成失败：' + (r.data.error || '未知错误'); return; }
        $('qrSvg').innerHTML = r.data.svg || '';
        $('qrUrl').textContent = r.data.url || '';
        $('qrBox').classList.remove('hidden');
        updateQrState(r.data.state || r.data);
        S.qrTimer = setInterval(pollQr, 2000);
    }
    function updateQrState(st) {
        if (!st) return;
        const map = { waiting: '请用手机 QQ 扫码并确认', starting: '正在启动…', success: '绑定成功，凭据已保存，正在重载…', expired: '二维码已过期，正在刷新…', cancelled: '已取消', error: '扫码失败：' + (st.error || ''), idle: '空闲' };
        $('qrState').textContent = map[st.state] || String(st.state || '');
        if (st.state === 'success' || st.state === 'error') { stopQrPoll(); if (st.state === 'success') $('qrSvg').textContent = ''; }
    }
    async function pollQr() {
        const r = await api('GET', '/api/qr/status');
        if (!r.ok) return;
        updateQrState(r.data);
    }
    async function cancelQr() {
        const r = await api('POST', '/api/qr/cancel', {});
        stopQrPoll(); $('qrSvg').textContent = ''; $('qrBox').classList.add('hidden');
        $('qrState').textContent = r.ok && r.data.cancelled ? '已取消扫码会话' : '没有进行中的扫码会话';
    }

    // ---- 插件 ----
    async function loadAddons() {
        const box = $('addonList'); clear(box);
        const r = await api('GET', '/api/addons');
        if (!r.ok) { box.appendChild(mk('div', 'msg err', r.data.error || '加载失败')); return; }
        const installed = r.data.installed || [];
        if (!installed.length) box.appendChild(mk('div', 'muted', 'addons 目录为空'));
        for (const a of installed) {
            const card = mk('div', 'tool');
            const title = mk('div', 'tk', (a.name || a.folder) + (a.version ? ' v' + a.version : ''));
            card.appendChild(title);
            card.appendChild(mk('div', 'td', (a.description || '无描述') + (a.author ? ' · ' + a.author : '') + ' · 目录 ' + a.folder));
            const tags = mk('div', 'tags');
            tags.appendChild(mk('span', 'tag', a.loaded ? '已加载' : '未加载'));
            if (a.id) tags.appendChild(mk('span', 'tag', 'id: ' + a.id));
            card.appendChild(tags);
            if (a.loaded) {
                const btn = mk('button', 'secondary', '卸载并删除代码');
                btn.type = 'button';
                btn.addEventListener('click', async () => {
                    if (!window.confirm('确认卸载 ' + a.name + '？将删除 addons/' + a.folder + '（data/addons 中的数据会保留）')) return;
                    const res = await api('POST', '/api/center/uninstall', { name: a.folder });
                    setMsg('globalMsg', res.ok ? 'done' : 'err', res.ok ? '已卸载 ' + a.name : (res.data.error || '卸载失败'));
                    await loadStatus(); loadAddons();
                });
                card.appendChild(btn);
            }
            box.appendChild(card);
        }
    }

    async function loadCenter() {
        const box = $('centerList'); clear(box);
        const q = $('centerSearch').value.trim();
        box.appendChild(mk('div', 'muted', '正在查询…'));
        const r = await api('GET', '/api/center/list?search=' + encodeURIComponent(q));
        clear(box);
        if (!r.ok) { box.appendChild(mk('div', 'msg err', r.data.error || '查询失败')); return; }
        const list = r.data.plugins || [];
        if (!list.length) { box.appendChild(mk('div', 'muted', '没有结果')); return; }
        for (const p of list) {
            const card = mk('div', 'tool');
            card.appendChild(mk('div', 'tk', (p.name || p.id) + (p.version ? ' v' + p.version : '')));
            card.appendChild(mk('div', 'td', (p.description || '无描述') + (p.author ? ' · ' + p.author : '')));
            const tags = mk('div', 'tags');
            tags.appendChild(mk('span', 'tag', 'id: ' + (p.id || '?')));
            if (p.installed) tags.appendChild(mk('span', 'tag', p.updateAvailable ? '有更新' : '已安装'));
            if (p.server_type) tags.appendChild(mk('span', 'tag', String(p.server_type)));
            card.appendChild(tags);
            if (!p.installed || p.updateAvailable) {
                const b = mk('button', '', p.updateAvailable ? '更新' : '安装'); b.type = 'button';
                b.addEventListener('click', async () => {
                    if (!window.confirm('确认安装 ' + (p.name || p.id) + '？附属插件会以完整 Node 权限运行，请确认来源可信。')) return;
                    b.disabled = true; setMsg('globalMsg', '', '正在安装 ' + (p.name || p.id) + '…');
                    const res = await api('POST', '/api/center/install', { id: String(p.id || ''), force: false });
                    setMsg('globalMsg', res.ok ? 'done' : 'err', res.ok ? '已安装 ' + (res.data.name || p.name) + (res.data.loaded ? ' 并加载' : '（加载失败见日志）') : (res.data.error || '安装失败'));
                    await loadStatus(); await loadCenter();
                });
                card.appendChild(b);
            }
            box.appendChild(card);
        }
    }

    // ---- AI 调试 ----
    function renderAi() {
        const st = S.status || {};
        const info = $('aiInfo'); clear(info);
        if (!st.ai) { info.appendChild(mk('div', 'muted', 'AI 插件未加载')); return; }
        const dl = mk('dl', 'kv');
        const add = (k, v) => { dl.appendChild(mk('dt', '', k)); dl.appendChild(mk('dd', '', v)); };
        add('状态', st.ai.enabled ? '已启用' : '未启用（在配置 → HuHoBot AI 中设置）');
        add('模型', st.ai.model || '—');
        add('AI 管理员数', st.ai.adminCount || 0);
        add('工具', (st.tools || []).map((t) => t.key + '（' + t.permission + '）').join('、') || '无');
        add('Skill', (st.skills || []).map((s) => s.name + '（需确认）').join('、') || '无');
        info.appendChild(dl);
        const log = $('chatLog'); clear(log);
        for (const m of S.chat) log.appendChild(mk('div', 'bubble ' + (m.role === 'user' ? 'user' : 'assistant'), m.content));
    }
    async function sendChat(ev) {
        ev.preventDefault();
        const input = $('chatInput'); const text = input.value.trim();
        if (!text) return;
        const st = S.status || {};
        if (!st.ai) { setMsg('chatMsg', 'err', '未安装/未加载 AI 插件'); return; }
        input.value = '';
        S.chat.push({ role: 'user', content: text });
        renderAi();
        setMsg('chatMsg', '', '思考中…');
        const r = await api('POST', '/api/chat', { messages: S.chat, allowTools: $('chatTools').checked === true });
        if (r.ok) {
            S.chat.push({ role: 'assistant', content: r.data.reply || '' });
            setMsg('chatMsg', '', '');
        } else setMsg('chatMsg', 'err', r.data.error || '调用失败');
        renderAi();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
