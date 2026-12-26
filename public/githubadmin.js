/* Manage -> GitHub & Hugging Face Push (admin). The unlock key stays in memory only. */
(function () {
    'use strict';
    let key = null, box, provider = 'github', hfFilter = 'all', repos = [], up = null, info = null;
    const $ = s => box.querySelector(s), $$ = s => [...box.querySelectorAll(s)];
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
    const isHF = () => provider === 'huggingface';
    const pName = () => isHF() ? 'Hugging Face' : 'GitHub';
    const typeMeta = t => t === 'space' ? { icon: '🚀', label: 'Space' } : t === 'dataset' ? { icon: '📊', label: 'Dataset' } : t === 'model' ? { icon: '🧠', label: 'Model' } : { icon: '📁', label: '' };
    const typeBadge = t => {
        if (!t) return '';
        const m = typeMeta(t);
        return `<span class="gh-badge gh-b-${esc(t)}">${m.icon} ${m.label}</span>`;
    };
    const qs = obj => new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

    async function api(path, body) {
        const headers = { Authorization: 'Bearer ' + localStorage.getItem('jwtToken') };
        if (key) headers['X-GH-Unlock'] = key;
        const opt = { headers, method: body === null ? 'DELETE' : 'GET' };
        if (body) {
            opt.method = 'POST';
            if (body instanceof FormData) opt.body = body;
            else { headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
        }
        const r = await fetch('/api/admin/github' + path, opt);
        const d = await r.json().catch(() => ({ message: 'Server error ' + r.status }));
        if (d.code === 'LOCKED') { key = null; lockScreen(); }
        if (!d.success) throw new Error(d.message || 'Failed');
        return d;
    }
    const fmtBytes = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : (n || 0) + ' B';
    async function downloadBlob(path, body, fallbackName) {
        const headers = { Authorization: 'Bearer ' + localStorage.getItem('jwtToken'), 'Content-Type': 'application/json' };
        if (key) headers['X-GH-Unlock'] = key;
        const r = await fetch('/api/admin/github' + path, { method: 'POST', headers, body: JSON.stringify(body) });
        if (!r.ok) {
            const d = await r.json().catch(() => ({ message: 'Download error ' + r.status }));
            if (d.code === 'LOCKED') { key = null; lockScreen(); }
            throw new Error(d.message || 'Download failed');
        }
        const cd = r.headers.get('Content-Disposition') || '';
        const m = cd.match(/filename="([^"]+)"/i);
        const fname = (m && m[1]) || fallbackName || 'download';
        const blob = await r.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fname;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        return fname;
    }
    const say = (t, sel = '#gh-msg') => { const e = $(sel); if (e) e.textContent = t; };
    const run = fn => async ev => {
        const b = ev && ev.currentTarget; if (b) b.disabled = true;
        if (b) b.classList.add('busy');
        say('⏳ थांबा…');
        try { await fn(); if ($('#gh-msg') && $('#gh-msg').textContent === '⏳ थांबा…') say(''); } catch (e) { say('❌ ' + e.message); }
        if (b) { b.disabled = false; b.classList.remove('busy'); }
    };
    const on = (sel, fn, type = 'onclick') => { const el = $(sel); if (el) el[type] = run(fn); };
    const view = html => { $('#gh-body').innerHTML = html + '<p id="gh-msg" style="white-space:pre-wrap"></p>'; };

    const CSS = `#ghp{position:fixed;inset:0;z-index:9999;overflow:auto;background:var(--bg-color,#0f172a);color:var(--text-primary,#e2e8f0);padding:12px 12px 80px;line-height:1.5}
#ghp>div{max-width:720px;margin:auto}#ghp *{box-sizing:border-box}#ghp h3{font-size:1rem;margin:20px 0 6px}
#ghp input:not([type=checkbox]),#ghp select{font:inherit;padding:9px;border-radius:6px;border:1px solid #64748b;background:transparent;color:inherit;max-width:100%}#ghp option{color:#000}
#ghp .btn{width:auto;min-height:40px;margin:4px 4px 4px 0;padding:8px 14px;cursor:pointer;transition:transform .08s}
#ghp .btn:active{transform:scale(.95);filter:brightness(1.3)}#ghp .btn:disabled{opacity:.6;cursor:wait}
#ghp .busy::after{content:'';display:inline-block;width:12px;height:12px;margin-left:8px;border:2px solid;border-right-color:transparent;border-radius:50%;animation:ghs .7s linear infinite}@keyframes ghs{to{transform:rotate(1turn)}}
#ghp label{display:block;padding:5px 0;overflow-wrap:anywhere}#ghp progress{width:100%;height:12px;accent-color:#22c55e}
#ghp pre{overflow:auto}#ghp .drop{border:2px dashed #64748b;border-radius:8px;padding:14px;text-align:center}
#ghp pre,#ghp code,#ghp input{user-select:text;-webkit-user-select:text}
#ghp .gh-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0 14px;padding:6px;border-radius:10px;background:rgba(148,163,184,.16);border:1px solid rgba(100,116,139,.3)}
#ghp .gh-tab{flex:1;min-width:130px;margin:0;border-radius:8px;background:transparent;color:inherit;border:1px solid transparent;font-weight:600}
#ghp .gh-tab:hover{background:rgba(100,116,139,.15)}
#ghp .gh-tab.active,#ghp .gh-tab.active:hover{background:#2563eb;color:#fff;border-color:#1d4ed8}
#ghp .gh-tab.active.gh-tab-hf,#ghp .gh-tab.active.gh-tab-hf:hover{background:#d97706;color:#fff;border-color:#b45309}
#ghp .gh-chips{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
#ghp .gh-chip{min-height:32px;padding:4px 10px;font-size:.85rem;border-radius:999px;border:1px solid #64748b;background:transparent;color:inherit;cursor:pointer}
#ghp .gh-chip.active{background:#d97706;color:#fff;border-color:#b45309}
#ghp .gh-badge{display:inline-block;font-size:.72rem;padding:1px 6px;border-radius:4px;margin-right:4px;vertical-align:middle;font-weight:600}
#ghp .gh-b-space{background:#dbeafe;color:#1d4ed8;border:1px solid #93c5fd}
#ghp .gh-b-model{background:#f3e8ff;color:#7e22ce;border:1px solid #d8b4fe}
#ghp .gh-b-dataset{background:#d1fae5;color:#047857;border:1px solid #6ee7b7}
#ghp .gh-b-lfs{background:#fef3c7;color:#92400e;border:1px solid #fcd34d}
#ghp .gh-empty{opacity:.8;font-size:.92rem;padding:6px 0}
#gh-msg{position:fixed;left:0;right:0;bottom:0;margin:0;padding:10px 16px;background:#1e293b;color:#fff;white-space:pre-wrap;z-index:10000}#gh-msg:empty{display:none}`;
    let picks = [];
    const bar = (name, done, total, note) => `<div>${esc(name)} <small>${esc(note)}</small><progress max="${total || 1}" value="${done}"></progress></div>`;
    const result = r => r.ok
        ? `<p>✅ ${typeBadge(r.repoType)}${esc(r.repo)} ${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">commit बघा</a>` : esc(r.info)}</p>`
        : `<p>❌ ${typeBadge(r.repoType)}${esc(r.repo)}: ${esc(r.error)}</p>`;

    function tabsHtml() {
        return `<div class="gh-tabs" role="tablist">
          <button type="button" class="btn gh-tab ${!isHF() ? 'active' : ''}" data-p="github">🐙 GitHub</button>
          <button type="button" class="btn gh-tab ${isHF() ? 'active gh-tab-hf' : ''}" data-p="huggingface">🤗 Hugging Face</button>
        </div>`;
    }
    function bindTabs(onSwitch) {
        $$('.gh-tab').forEach(btn => {
            btn.onclick = run(async () => {
                const next = btn.dataset.p;
                if (next === provider) return;
                provider = next;
                hfFilter = 'all';
                if (up) { await api('/upload', null).catch(() => {}); up = null; picks = []; }
                await onSwitch();
            });
        });
    }

    // polls live per-repo progress while a push/revert runs
    async function watch(sel, job) {
        let live = true;
        const poll = async () => {
            try { const { progress } = await api('/progress'); if (live && $(sel)) $(sel).innerHTML = Object.entries(progress).map(([r, p]) => bar(r, p.phase === 'done' ? p.total : p.done, p.total, `${p.phase} ${p.done}/${p.total}`)).join(''); } catch (e) {}
            if (live) setTimeout(poll, 1000);
        };
        const work = job(); poll();
        try { return await work; } finally { live = false; if ($(sel)) $(sel).innerHTML = ''; }
    }
    const send = fd => new Promise((ok, no) => {
        const x = new XMLHttpRequest();
        x.open('POST', '/api/admin/github/upload');
        x.setRequestHeader('Authorization', 'Bearer ' + localStorage.getItem('jwtToken'));
        x.setRequestHeader('X-GH-Unlock', key);
        x.upload.onprogress = e => { if (e.lengthComputable) say(`⬆️ Upload ${Math.round(e.loaded / e.total * 100)}%`); };
        x.onload = () => { let d = {}; try { d = JSON.parse(x.responseText); } catch (e) {} d.success ? ok(d) : no(new Error(d.message || 'Upload failed')); };
        x.onerror = () => no(new Error('Network error'));
        x.send(fd);
    });

    async function pushes() {
        const { pushes: list } = await api('/pushes?' + qs({ provider }));
        view(`${tabsHtml()}<button class="btn" id="gh-back">← मागे</button><h3>${esc(pName())} · शेवटचे ${list.length} push</h3>
          <p>एका push मधले सर्व किंवा काही repos निवडून revert करा.</p><div id="gh-prog"></div><div id="gh-res"></div>`
          + (list.map((p, i) => `<div class="gh-p"><h3>${i + 1}. 📦 ${esc(p.source || p.message)}</h3><small>${esc(p.message)}, ${esc(new Date(p.at).toLocaleString())}</small>
            ${p.items.map(x => {
                const val = x.repoType ? `${x.repoType}:${x.repo}` : x.repo;
                return x.status === 'ok'
                    ? `<label><input type="checkbox" class="gh-rr" value="${esc(val)}" checked> ${typeBadge(x.repoType)}${esc(x.repo)} (${x.files} files)</label>`
                    : `<div>${typeBadge(x.repoType)}${esc(x.repo)}: ${esc(x.status)}</div>`;
            }).join('')}
            <button class="btn gh-one" data-i="${i}">↩️ निवडलेले repos revert</button>${i ? `<button class="btn gh-last" data-i="${i}">⏪ शेवटचे ${i + 1} push पूर्ण revert</button>` : ''}</div>`).join('') || '<p>अजून push नाही. Push केल्यावर इथे दिसेल.</p>'));
        bindTabs(pushes);
        on('#gh-back', home);
        const revert = body => run(async () => {
            const payload = { provider, ...body };
            const d = await api('/revert', payload);
            const show = d.results.map(r => `${r.ok ? '✅' : '❌'} ${r.repoType ? `[${r.repoType}] ` : ''}${r.repo}: ${r.ok ? r.info : r.error}`).join('\n');
            if (!d.results.some(r => r.ok)) { $('#gh-res').innerHTML = d.results.map(result).join(''); return; }
            if (!confirm(`Revert करायचे?\n${show}`)) return;
            const out = await watch('#gh-prog', () => api('/revert', { ...payload, confirm: true }));
            await pushes();
            $('#gh-res').innerHTML = out.results.map(result).join('');
            $('#gh-res').scrollIntoView();
        });
        $$('.gh-one').forEach(btn => {
            btn.onclick = ev => revert({ ids: [list[btn.dataset.i].id], repos: [...btn.parentNode.querySelectorAll('.gh-rr:checked')].map(c => c.value) })(ev);
        });
        $$('.gh-last').forEach(btn => {
            btn.onclick = revert({ ids: list.slice(0, Number(btn.dataset.i) + 1).map(p => p.id) });
        });
    }

    window.openGithubPanel = function (initialProvider) {
        if (initialProvider === 'huggingface' || initialProvider === 'github') provider = initialProvider;
        if (!box) {
            box = document.createElement('div');
            box.id = 'ghp';
            document.head.appendChild(Object.assign(document.createElement('style'), { textContent: CSS }));
            box.innerHTML = '<div style="max-width:720px;margin:auto"><button class="btn" id="gh-x">✕ Close</button><h2>🛠 Manage · GitHub / Hugging Face Push</h2><div id="gh-body"></div></div>';
            document.body.appendChild(box);
            $('#gh-x').onclick = () => { if (key) api('/upload', null).catch(() => {}); picks = []; key = null; up = null; info = null; box.style.display = 'none'; };
        }
        box.style.display = 'block';
        lockScreen();
    };

    function lockScreen() {
        view('<p>सुरक्षेसाठी तुमचा password पुन्हा टाका.</p><input type="password" id="gh-pw" autocomplete="current-password"> <button class="btn" id="gh-go">🔓 Unlock</button>');
        const unlock = async () => { key = (await api('/unlock', { password: $('#gh-pw').value })).key; await home(); };
        on('#gh-go', unlock);
        $('#gh-pw').onkeydown = e => { if (e.key === 'Enter') $('#gh-go').click(); };
    }

    async function home() {
        const { accounts } = await api('/accounts?' + qs({ provider }));
        picks = []; up = null; info = null;
        const accHtml = accounts.length
            ? `<select id="gh-acc">${accounts.map(a => `<option>${esc(a)}</option>`).join('')}</select>`
            : `<span class="gh-empty">अजून ${esc(pName())} account जोडलेले नाही.</span><select id="gh-acc" style="display:none"></select>`;
        const repoTitle = isHF() ? '2. Hugging Face Repo निवडा (Spaces / Models / Datasets)' : '2. Repo निवडा (एक किंवा अनेक)';
        view(`${tabsHtml()}<button class="btn" id="gh-log">⏪ Push history / Revert</button>
          <h3>1. ${esc(pName())} Account</h3>
          <p>${accHtml} <button class="btn" id="gh-add">➕ Add account</button></p>
          <h3>${repoTitle}</h3>
          <div id="gh-chips" class="gh-chips" style="${isHF() ? '' : 'display:none'}"></div>
          <p><label style="display:inline"><input type="checkbox" id="gh-all"> Select all repos</label> · <input id="gh-find" placeholder="repo शोधा"></p>
          <div id="gh-repos" style="max-height:220px;overflow:auto;border:1px solid #64748b;border-radius:6px;padding:8px"></div>
          <p id="gh-br"></p>
          <h3>3. Files</h3><div class="drop" id="gh-drop">एक ZIP, किंवा अनेक files इथे drop करा<br><input type="file" id="gh-files" multiple></div><div id="gh-list"></div>`);
        bindTabs(home);

        const applyFilter = () => {
            const q = ($('#gh-find').value || '').toLowerCase();
            $$('.gh-r').forEach(c => {
                const typeOk = !isHF() || hfFilter === 'all' || c.dataset.type === hfFilter;
                const textOk = c.value.toLowerCase().includes(q);
                c.parentNode.style.display = (typeOk && textOk) ? 'block' : 'none';
            });
        };

        const renderChips = () => {
            if (!isHF()) { $('#gh-chips').innerHTML = ''; return; }
            const counts = { all: repos.length, space: 0, model: 0, dataset: 0 };
            for (const r of repos) if (counts[r.repo_type] !== undefined) counts[r.repo_type]++;
            const defs = [
                ['all', `All (${counts.all})`],
                ['space', `🚀 Spaces (${counts.space})`],
                ['model', `🧠 Models (${counts.model})`],
                ['dataset', `📊 Datasets (${counts.dataset})`]
            ];
            $('#gh-chips').innerHTML = defs.map(([k, lbl]) => `<button type="button" class="gh-chip ${hfFilter === k ? 'active' : ''}" data-t="${k}">${lbl}</button>`).join('');
            $$('.gh-chip').forEach(ch => {
                ch.onclick = () => {
                    hfFilter = ch.dataset.t;
                    $$('.gh-chip').forEach(x => x.classList.toggle('active', x.dataset.t === hfFilter));
                    applyFilter();
                };
            });
        };

        const loadRepos = async () => {
            info = null; $('#gh-br').innerHTML = ''; $('#gh-all').checked = false;
            const a = $('#gh-acc').value;
            repos = a ? (await api('/repos?' + qs({ provider, account: a }))).repos : [];
            renderChips();
            $('#gh-repos').innerHTML = repos.length
                ? repos.map(r => `<label style="display:block"><input type="checkbox" class="gh-r" value="${esc(r.full_name)}" data-type="${esc(r.repo_type || '')}"> ${r.private ? '🔒' : (isHF() ? '' : '📁')} ${typeBadge(r.repo_type)}${esc(r.full_name)}</label>`).join('')
                : `<div class="gh-empty">${a ? 'कोणतेही writable repo सापडले नाही.' : 'आधी account जोडा.'}</div>`;
            $$('.gh-r').forEach(c => { c.onchange = run(() => picked()); });
            applyFilter();
        };
        on('#gh-acc', loadRepos, 'onchange');
        on('#gh-all', async () => {
            const onVal = $('#gh-all').checked;
            $$('.gh-r').forEach(c => { if (c.parentNode.style.display !== 'none') c.checked = onVal; });
            await picked();
        }, 'onchange');
        $('#gh-find').oninput = applyFilter;
        on('#gh-add', async () => {
            const hint = isHF()
                ? 'Hugging Face token (hf_... — Write permission असलेला):'
                : 'GitHub token (repo scope / Contents Read & Write):';
            const ph = isHF() ? 'hf_...' : 'ghp_... / github_pat_...';
            view(`${tabsHtml()}<p>${esc(hint)}</p><input type="password" id="gh-tok" placeholder="${ph}" autocomplete="off" style="width:100%;max-width:420px"><p><button class="btn" id="gh-save">Save</button> <button class="btn" id="gh-back">Back</button></p>`);
            bindTabs(home);
            on('#gh-save', async () => { await api('/accounts', { provider, token: $('#gh-tok').value }); await home(); });
            on('#gh-back', home);
            $('#gh-tok').onkeydown = e => { if (e.key === 'Enter') $('#gh-save').click(); };
        });
        const add = async list => {
            for (const f of list) picks = picks.filter(p => p.name !== f.name).concat(f);
            $('#gh-files').value = '';
            if (!picks.length) return;
            const fd = new FormData();
            picks.forEach(f => fd.append('files', f));
            up = await send(fd);
            say(`✅ ${picks.length} file(s) तयार`); files();
        };
        on('#gh-files', () => add([...$('#gh-files').files]), 'onchange');
        $('#gh-drop').ondragover = e => e.preventDefault();
        $('#gh-drop').ondrop = e => { e.preventDefault(); const list = [...e.dataTransfer.files]; run(() => add(list))(); };
        on('#gh-log', pushes);
        await loadRepos();
    }

    const selected = () => $$('.gh-r:checked').map(c => ({ repo: c.value, repoType: c.dataset.type || null }));

    // one repo selected -> branch choice, folder suggestions and undo
    async function picked(branch) {
        info = null; $('#gh-br').innerHTML = '';
        const s = selected();
        if (s.length === 1) {
            const acc = $('#gh-acc').value;
            info = await api('/repo?' + qs({ provider, account: acc, repo: s[0].repo, repoType: s[0].repoType || '', branch: branch || '' }));
            const dlBtn = isHF() ? ' <button class="btn" id="gh-dl">📥 Download ZIP / Files</button>' : '';
            $('#gh-br').innerHTML = `🌿 <select id="gh-branch">${info.branches.map(b => `<option ${b === info.branch ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select>${dlBtn} <button class="btn" id="gh-hist">⏪ Undo / Restore</button>`;
            on('#gh-branch', () => picked($('#gh-branch').value), 'onchange');
            if (isHF()) on('#gh-dl', () => downloadView(acc, s[0].repo, info.branch, s[0].repoType, info.fileMeta || info.files.map(p => ({ path: p, size: 0, lfs: false }))));
            on('#gh-hist', () => history(acc, s[0].repo, info.branch, s[0].repoType));
        } else if (s.length) $('#gh-br').textContent = `${s.length} repos · प्रत्येकाची default branch`;
        if (up) files();
    }

    function files() {
        const dirs = info ? info.dirs : [];
        // keep ticks and folders already chosen
        const old = {};
        $$('.gh-f').forEach(r => { old[r.dataset.id + r.dataset.path] = { c: r.querySelector('.gh-t').checked, d: (r.querySelector('.gh-d') || {}).value }; });
        const rows = up.files.map(f => {
            const o = old[f.id + f.path] || {};
            const found = !up.isZip && info ? info.files.filter(p => p.split('/').pop() === f.path).map(p => p.split('/').slice(0, -1).join('/') || '/') : [];
            const d = o.d !== undefined ? o.d : (found.length === 1 ? found[0] : '');
            return `<div class="gh-f" data-id="${f.id}" data-path="${esc(f.path)}"><label><input type="checkbox" class="gh-t" ${o.c === false ? '' : 'checked'}> ${esc(f.path)}</label>${up.isZip ? '' : ` → <input class="gh-d" list="gh-dirs" value="${esc(d)}" placeholder="folder (रिकामे = main)">`}</div>`;
        }).join('');
        $('#gh-list').innerHTML = `<datalist id="gh-dirs">${dirs.map(d => `<option value="${esc(d)}">`).join('')}</datalist>${rows}
          ${up.isZip ? '' : '<p><small>एकच file अनेक folders मध्ये: wapi, utils (comma वापरा)</small></p>'}
          ${up.wrapper ? '<p>📁 Wrapper folder: <select id="gh-wrap"><option value="auto">Auto</option><option value="remove">Remove</option><option value="keep">Keep</option></select></p>' : ''}
          ${up.isZip ? '<p><label><input type="checkbox" id="gh-del"> 🗑 ZIP मध्ये नसलेल्या files delete करा</label></p>' : ''}
          <h3>4. तपासा आणि push करा</h3><button class="btn" id="gh-prev">👁 Preview (अजून push होत नाही)</button><button class="btn" id="gh-clear">🗑 Files काढा</button><div id="gh-out"></div>`;
        on('#gh-prev', preview);
        on('#gh-clear', async () => { await api('/upload', null); picks = []; up = null; $('#gh-list').innerHTML = ''; });
    }

    // paths -> "tree" text
    function tree(r) {
        const root = {};
        for (const [list, mark] of [[r.added, '🆕'], [r.changed, '♻️'], [r.deleted, '🗑']]) for (const p of list) {
            const parts = p.split('/'), name = parts.pop();
            let n = root;
            for (const d of parts) n = n[d + '/'] || (n[d + '/'] = {});
            n[name] = mark;
        }
        const draw = (n, pad) => Object.keys(n).sort((a, b) => b.endsWith('/') - a.endsWith('/') || a.localeCompare(b))
            .map((k, i, all) => { const last = i === all.length - 1; return pad + (last ? '└── ' : '├── ') + (typeof n[k] === 'string' ? n[k] + ' ' + k : k + '\n' + draw(n[k], pad + (last ? '    ' : '│   '))); }).join('\n');
        return draw(root, '');
    }

    async function preview() {
        const targets = selected().map(t => ({ repo: t.repo, repoType: t.repoType, branch: info ? info.branch : '' }));
        const items = $$('.gh-f').filter(r => r.querySelector('.gh-t').checked).map(r => ({
            id: Number(r.dataset.id),
            folders: r.querySelector('.gh-d') ? r.querySelector('.gh-d').value.split(',').map(x => x.trim()) : []
        }));
        const d = await api('/preview', { provider, account: $('#gh-acc').value, targets, items, wrap: $('#gh-wrap') && $('#gh-wrap').value, deleteMissing: !!($('#gh-del') && $('#gh-del').checked) });
        const count = d.repos.reduce((n, r) => n + (r.error || r.tooMany ? 0 : r.added.length + r.changed.length + r.deleted.length), 0);
        $('#gh-out').innerHTML = d.repos.map(r => r.error ? `<p>❌ ${typeBadge(r.repoType)}${esc(r.repo)}: ${esc(r.error)}</p>` :
            `<h4>${typeBadge(r.repoType)}${esc(r.repo)} (${esc(r.branch)})</h4><pre style="overflow:auto">${esc(tree(r) || 'बदल नाही')}</pre><small>⏭ same: ${r.unchanged}${r.tooMany ? ' · ⛔ खूप files' : ''}</small>
             ${r.conflicts.map(c => `<div>⚠️ skip: ${esc(c)}</div>`).join('')}
             ${r.lookalikes.map(l => `<div>⚠️ ${esc(l.path)} नवीन आहे; त्याच नावाची: ${esc(l.similar.join(', '))}</div>`).join('')}`).join('')
            + (count ? '<p><input id="gh-cm" placeholder="Commit message" style="width:100%"></p><button class="btn" id="gh-push">✅ Confirm & Push</button><div id="gh-prog"></div>' : '');
        if (!count) return;
        on('#gh-push', async () => {
            const dels = d.repos.reduce((n, r) => n + (r.deleted ? r.deleted.length : 0), 0);
            const names = d.repos.filter(r => !r.error).map(r => (r.repoType ? `[${r.repoType}] ` : '') + r.repo).join('\n');
            if (!confirm(`या ${pName()} repos वर push करायचे?\n${names}`)) return;
            if (dels && !confirm(`⚠️ ${dels} files DELETE होतील. नक्की?`)) return;
            say('🚀 Pushing…');
            const { results } = await watch('#gh-prog', () => api('/push', { planId: d.planId, message: $('#gh-cm').value, confirmDelete: dels > 0 }));
            up = null; picks = [];
            $('#gh-list').innerHTML = results.map(result).join('') + '<p>Server वरच्या ZIP/files delete झाल्या.</p><button class="btn" id="gh-new">➕ पुढचा push करा</button>';
            // same repos stay ticked; only the files are reset
            on('#gh-new', async () => { $('#gh-list').innerHTML = ''; await picked(info && info.branch); say('✅ नवीन ZIP/files निवडा'); $('#gh-drop').scrollIntoView(); });
            $('#gh-files').value = ''; say('');
        });
    }

    async function downloadView(account, repo, branch, repoType, fileMeta) {
        const list = [...fileMeta].sort((a, b) => a.path.localeCompare(b.path));
        const totalSize = list.reduce((n, f) => n + (f.size || 0), 0);
        view(`<button class="btn" id="gh-back">← मागे</button>
          <h3>📥 Download · ${typeBadge(repoType)}${esc(repo)} (${esc(branch)})</h3>
          <p><button class="btn" id="gh-dl-all" style="background:#0ea5e9;color:#fff;border-color:#0284c7">📦 पूर्ण Repo ZIP डाउनलोड करा (${list.length} files · ${fmtBytes(totalSize)})</button></p>
          <h3>किंवा अनेक Files निवडा</h3>
          <p><label style="display:inline"><input type="checkbox" id="gh-dl-chkall"> Select all</label> · <input id="gh-dl-find" placeholder="file शोधा"> · <small id="gh-dl-cnt">0 selected</small></p>
          <div id="gh-dl-list" style="max-height:260px;overflow:auto;border:1px solid #64748b;border-radius:6px;padding:8px">${list.length
            ? list.map(f => `<label style="display:block"><input type="checkbox" class="gh-dl-f" value="${esc(f.path)}" data-size="${f.size || 0}"> ${esc(f.path)} <small style="opacity:.75">(${fmtBytes(f.size)})</small>${f.lfs ? ' <span class="gh-badge gh-b-lfs">LFS</span>' : ''}</label>`).join('')
            : '<div class="gh-empty">या repo मध्ये कोणतीही file नाही.</div>'}</div>
          <p style="margin-top:10px">
            <button class="btn" id="gh-dl-sel-zip">📦 निवडलेल्या Files ची ZIP डाउनलोड करा</button>
            <button class="btn" id="gh-dl-sel-each">📄 निवडलेल्या Files वेगवेगळ्या डाउनलोड करा</button>
          </p>`);
        on('#gh-back', home);
        const pickedFiles = () => $$('.gh-dl-f:checked').map(c => c.value);
        const updateCnt = () => {
            const sel = $$('.gh-dl-f:checked');
            const bytes = sel.reduce((n, c) => n + Number(c.dataset.size || 0), 0);
            $('#gh-dl-cnt').textContent = `${sel.length} selected (${fmtBytes(bytes)})`;
        };
        $$('.gh-dl-f').forEach(c => { c.onchange = updateCnt; });
        $('#gh-dl-find').oninput = () => {
            const q = ($('#gh-dl-find').value || '').toLowerCase();
            $$('.gh-dl-f').forEach(c => { c.parentNode.style.display = c.value.toLowerCase().includes(q) ? 'block' : 'none'; });
        };
        $('#gh-dl-chkall').onchange = () => {
            const v = $('#gh-dl-chkall').checked;
            $$('.gh-dl-f').forEach(c => { if (c.parentNode.style.display !== 'none') c.checked = v; });
            updateCnt();
        };
        on('#gh-dl-all', async () => {
            say('📦 पूर्ण Repo ZIP तयार होत आहे…');
            const fn = await downloadBlob('/download-zip', { provider, account, repo, repoType, branch }, repo.split('/').pop() + '.zip');
            say(`✅ डाउनलोड सुरू झाले: ${fn}`);
        });
        on('#gh-dl-sel-zip', async () => {
            const paths = pickedFiles();
            if (!paths.length) throw new Error('आधी किमान एक file निवडा.');
            say(`📦 ${paths.length} file(s) ची ZIP तयार होत आहे…`);
            const fn = await downloadBlob('/download-zip', { provider, account, repo, repoType, branch, paths }, repo.split('/').pop() + '-files.zip');
            say(`✅ डाउनलोड सुरू झाले: ${fn}`);
        });
        on('#gh-dl-sel-each', async () => {
            const paths = pickedFiles();
            if (!paths.length) throw new Error('आधी किमान एक file निवडा.');
            if (paths.length > 10 && !confirm(`${paths.length} files वेगवेगळ्या डाउनलोड होतील. ZIP ऐवजी पुढे जायचे?`)) return;
            for (let i = 0; i < paths.length; i++) {
                const fp = paths[i];
                say(`⬇️ Downloading ${i + 1}/${paths.length}: ${fp.split('/').pop()}…`);
                await downloadBlob('/download-file', { provider, account, repo, repoType, branch, path: fp }, fp.split('/').pop());
                if (i < paths.length - 1) await new Promise(r => setTimeout(r, 250));
            }
            say(`✅ ${paths.length} file(s) डाउनलोड झाल्या.`);
        });
    }

    async function history(account, repo, branch, repoType) {
        const { commits } = await api('/history?' + qs({ provider, account, repo, repoType: repoType || '', branch }));
        view(`<h4>${typeBadge(repoType)}${esc(repo)} (${esc(branch)})</h4>${commits.slice(0, 5).map((c, i) => `<p>${esc(c.sha.slice(0, 7))} · ${esc(c.message)} · ${esc(c.author)}${commits[i + 1] ? ` <button class="btn gh-u" data-n="${i + 1}">↩️ Undo last ${i + 1}</button>` : ''}</p>`).join('')}<button class="btn" id="gh-back">Back</button>`);
        on('#gh-back', home);
        $$('.gh-u').forEach(btn => {
            btn.onclick = run(async () => {
                const body = { provider, account, repo, repoType: repoType || undefined, branch, n: Number(btn.dataset.n), expected: commits[0].sha };
                const d = await api('/restore', body);
                if (!confirm(`Undo ${body.n}?\nजुन्या होतील: ${d.reverted.length}\nपरत येतील: ${d.restored.length}\nकाढल्या जातील: ${d.removed.length}\n${d.removed.slice(0, 15).join('\n')}`)) return;
                await api('/restore', { ...body, confirm: true });
                await history(account, repo, branch, repoType);
                say('✅ Restore झाले');
            });
        });
    }

    function syncManageBtn() {
        try {
            const u = JSON.parse(localStorage.getItem('currentUser') || 'null');
            const b = document.getElementById('btn-github');
            if (b) b.classList.toggle('hidden', !(u && u.isAdmin));
        } catch (e) {}
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncManageBtn);
    else syncManageBtn();
})();
