'use strict';
// Web "Manage -> GitHub / Hugging Face Push". Admin only + password unlock. Tokens never leave the server.
const express = require('express');
const crypto = require('crypto');
const buffer = require('buffer');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const axios = require('axios');
const rateLimit = require('express-rate-limit');
const { authMiddleware } = require('../middleware/auth');
const User = require('../models/User');
const PushLog = require('../models/PushLog');
const gh = require('../utils/githubPush');
const hf = require('../utils/huggingfacePush');
const { mongoStore } = require('../utils/githubPushBot');

const router = express.Router();
const stores = {
    github: mongoStore(),
    huggingface: hf.mongoStore()
};
const TTL = 20 * 60 * 1000, UNLOCK_TTL = 15 * 60 * 1000, MAX_UP = 50 * 1024 * 1024;
const unlocks = new Map(), fails = new Map(), jobs = new Map(), progress = new Map(), busy = new Set();   // jobs: userId -> uploaded files + plans

function notify(text) {
    const t = String(process.env.TELEGRAM_BOT_TOKENS || '').split(',')[0].replace(/['"\s]/g, ''), chat = String(process.env.ADMIN_TG_ID || '').replace(/['"\s]/g, '').split(',')[0];
    if (t && chat) axios.post(`https://api.telegram.org/bot${t}/sendMessage`, { chat_id: chat, text: text.slice(0, 3900) }, { timeout: 10000 }).catch(() => {});
}
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status, safe: true });
const wrap = fn => async (req, res) => {
    try { res.json({ success: true, ...(await fn(req)) }); }
    catch (e) {
        if (!e.safe && !e.isGitHub && !e.isHF) console.error('[githubweb]', e.message);
        res.status(e.safe ? e.status : 400).json({ success: false, code: e.code, message: e.safe || e.isGitHub || e.isHF ? e.message : 'Request failed' });
    }
};
function drop(uid) {
    const j = jobs.get(uid);
    if (!j) return;
    clearTimeout(j.timer);
    for (const b of j.buffers) b.fill(0);
    jobs.delete(uid);
}

function getProvider(req) {
    const raw = (req.body && req.body.provider) || (req.query && req.query.provider) || 'github';
    const p = String(raw).toLowerCase().trim();
    if (p === 'github' || p === 'gh') return 'github';
    if (p === 'huggingface' || p === 'hf') return 'huggingface';
    throw bad('Unsupported provider. Use github or huggingface.');
}
const providerLabel = p => p === 'huggingface' ? 'Hugging Face' : 'GitHub';
const engine = p => p === 'huggingface' ? hf : gh;
const targetLabel = (p, repo, repoType) => p === 'huggingface' && repoType ? `${repoType}:${repo}` : repo;

router.use(rateLimit({ windowMs: 5 * 60 * 1000, limit: 120, skip: r => r.path === '/progress', message: { success: false, message: 'Too many requests. Wait 5 minutes.' } }));
router.use(authMiddleware);
router.use(async (req, res, next) => {
    const u = await User.findById(req.user.id).select('isAdmin email password');
    if (!u || !u.isAdmin) return res.status(403).json({ success: false, message: 'Admin access required.' });
    req.admin = u; req.uid = String(u._id);
    next();
});

// Step-up: password again. 5 wrong = locked 30 min.
router.post('/unlock', wrap(async req => {
    const f = fails.get(req.uid) || { n: 0, until: 0 };
    if (f.until > Date.now()) throw bad('Locked for 30 minutes (too many wrong passwords).', 429);
    const pw = req.body && req.body.password;
    // count before the slow compare, so parallel guesses cannot all slip through
    f.n++; if (f.n >= 5) { f.until = Date.now() + 30 * 60 * 1000; f.n = 0; }
    fails.set(req.uid, f);
    const ok = typeof pw === 'string' && pw.length <= 200 && await bcrypt.compare(pw, req.admin.password);
    if (!ok) {
        if (f.until) notify(`🚨 Manage push panel locked: 5 wrong passwords for ${req.admin.email} (IP ${req.ip})`);
        throw bad('Wrong password.');
    }
    fails.delete(req.uid);
    const key = crypto.randomBytes(32).toString('hex');
    unlocks.set(req.uid, { key, sid: req.user.sid, until: Date.now() + UNLOCK_TTL });
    notify(`🔓 Manage push panel opened by ${req.admin.email} (IP ${req.ip})`);
    return { key };
}));
router.use((req, res, next) => {
    const u = unlocks.get(req.uid);
    if (!u || u.until < Date.now() || u.sid !== req.user.sid || req.get('X-GH-Unlock') !== u.key)
        return res.status(403).json({ success: false, code: 'LOCKED', message: 'Enter your password again.' });
    next();
});

async function account(provider, login) {
    const a = (await stores[provider].list()).find(x => x.login === login);
    if (!a) throw bad(`${providerLabel(provider)} account not found.`);
    return a;
}
const repoName = r => { if (typeof r !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(r)) throw bad('Bad repo name.'); return r; };

async function load(provider, token, repo, branch, repoType) {
    if (provider === 'huggingface') {
        const rt = hf.normalizeRepoType(repoType);
        const b = branch || (await hf.getRepo(token, repo, rt)).default_branch || 'main';
        const head = await hf.getHead(token, repo, b, rt);
        if (!head) throw bad(`${repo}: branch "${b}" not found or repo is empty.`);
        const remote = await hf.getRemoteTree(token, repo, head.treeSha, rt);
        return { branch: b, head, remote, repoType: rt };
    }
    const b = branch || (await gh.getRepo(token, repo)).default_branch;
    const head = await gh.getHead(token, repo, b);
    if (!head) throw bad(`${repo}: branch "${b}" not found or repo is empty.`);
    const remote = await gh.getRemoteTree(token, repo, head.treeSha);
    return { branch: b, head, remote, repoType: null };
}

router.get('/accounts', wrap(async req => {
    const provider = getProvider(req);
    return { provider, accounts: (await stores[provider].list()).map(a => a.login) };
}));
router.post('/accounts', wrap(async req => {
    const provider = getProvider(req);
    const t = String((req.body && req.body.token) || '').trim();
    if (provider === 'huggingface') {
        if (!/^hf_[A-Za-z0-9_-]{16,255}$/.test(t)) throw bad('This does not look like a Hugging Face token (must start with hf_).');
    } else {
        if (!/^[A-Za-z0-9_]{20,255}$/.test(t)) throw bad('This does not look like a GitHub token.');
    }
    const u = await engine(provider).getUser(t);
    await stores[provider].upsert(u.login, t);
    notify(`➕ ${req.admin.email} added/updated ${providerLabel(provider)} account @${u.login} from the web`);
    return { provider, login: u.login };
}));
router.get('/repos', wrap(async req => {
    const provider = getProvider(req);
    const { token } = await account(provider, req.query.account);
    return { provider, repos: await engine(provider).listRepos(token) };
}));
router.get('/repo', wrap(async req => {
    const provider = getProvider(req);
    const { token } = await account(provider, req.query.account), repo = repoName(req.query.repo);
    if (provider === 'huggingface') {
        const rt = hf.normalizeRepoType(req.query.repoType);
        const info = await hf.getRepo(token, repo, rt);
        const x = await load(provider, token, repo, req.query.branch || info.default_branch, rt);
        return { provider, repoType: rt, branch: x.branch, branches: await hf.listBranches(token, repo, rt, info.default_branch), dirs: [...x.remote.dirs], files: [...x.remote.files.keys()], fileMeta: [...x.remote.files.entries()].map(([path, f]) => ({ path, size: f.size || 0, lfs: !!f.lfsSha256 })) };
    }
    const info = await gh.getRepo(token, repo);
    const x = await load(provider, token, repo, req.query.branch || info.default_branch);
    return { provider, branch: x.branch, branches: await gh.listBranches(token, repo, info.default_branch), dirs: [...x.remote.dirs], files: [...x.remote.files.keys()] };
}));

router.get('/progress', wrap(async req => ({ progress: progress.get(req.uid) || {} })));
router.delete('/upload', wrap(async req => { drop(req.uid); return {}; }));

// one push/revert at a time per admin
const exclusive = fn => async req => {
    if (busy.has(req.uid)) throw bad('A push or revert is already running.');
    busy.add(req.uid);
    try { return await fn(req); } finally { busy.delete(req.uid); }
};
async function parallel(list, fn) {           // 3 repos at the same time
    let i = 0;
    await Promise.all([0, 1, 2].map(async () => { while (i < list.length) { const n = i++; await fn(list[n], n); } }));
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UP, files: 100, fields: 2, fieldSize: 100000 } }).array('files', 100);
router.post('/upload', (req, res, next) => {
    if (Number(req.get('content-length') || 0) > MAX_UP + 1024 * 1024) return res.status(413).json({ success: false, message: 'Max 50 MB.' });
    upload(req, res, e => e ? res.status(400).json({ success: false, message: e.message }) : next());
}, wrap(async req => {
    const list = req.files || [];
    if (!list.length) throw bad('No files.');
    if (list.reduce((n, f) => n + f.size, 0) > MAX_UP) throw bad('Max 50 MB.');
    drop(req.uid);
    const isZip = list.length === 1 && /\.zip$/i.test(list[0].originalname);
    let files, wrapper = null;
    if (isZip) {
        try { ({ files, wrapper } = await gh.parseZip(list[0].buffer)); } catch (e) { throw bad(e.message); }
    } else {
        files = list.map(f => {
            const name = Buffer.from(f.originalname, 'latin1').toString('utf8').split(/[\\/]/).pop();
            const d = f.buffer;
            return { segs: [name], size: d.length, exec: false, sha: gh.gitBlobSha(d), sha256: hf.sha256Hex(d), isText: !!d.length && !d.includes(0) && buffer.isUtf8(d), entry: { getData: () => d } };
        });
    }
    const source = list.length === 1 ? Buffer.from(list[0].originalname, 'latin1').toString('utf8') : `${list.length} files`;
    const job = { source, files, wrapper, isZip, buffers: list.map(f => f.buffer), plans: null, timer: setTimeout(() => drop(req.uid), TTL) };
    job.timer.unref();
    jobs.set(req.uid, job);
    return { isZip, wrapper, files: files.map((f, i) => ({ id: i, path: f.segs.join('/'), size: f.size })) };
}));

function cleanPath(p) {
    const s = String(p).replace(/\\/g, '/').split('/').map(x => x.trim()).filter(x => x && x !== '.');
    if (!s.length || s.some(x => x === '..' || x.toLowerCase() === '.git')) throw bad(`Unsafe path: ${p}`);
    return s;
}

// body: { provider, account, targets:[{repo,repoType,branch}], items:[{id, folders:[..]}], wrap:'auto'|'remove'|'keep', deleteMissing }
router.post('/preview', wrap(async req => {
    const b = req.body || {}, job = jobs.get(req.uid);
    if (!job) throw bad('Upload expired. Choose the files again.');
    const provider = getProvider(req);
    const eng = engine(provider);
    const { token, login } = await account(provider, b.account);
    if (!Array.isArray(b.targets) || !b.targets.length || b.targets.length > 100) throw bad('Select 1 to 100 repos.');
    if (!Array.isArray(b.items) || !b.items.length) throw bad('Tick at least one file.');
    const plans = [], out = [];
    for (const t of b.targets) {
        const repo = repoName(t.repo);
        const repoType = provider === 'huggingface' ? hf.normalizeRepoType(t.repoType) : null;
        try {
            const x = await load(provider, token, repo, t.branch, repoType);
            const strip = job.isZip && job.wrapper && (b.wrap === 'remove' || (b.wrap !== 'keep' && gh.suggestStrip({ files: job.files, wrapper: job.wrapper }, x.remote)));
            const all = new Set(job.files.map(f => (strip ? f.segs.slice(1) : f.segs).join('/')));
            const chosen = new Map();
            for (const it of b.items) {
                const f = job.files[it.id];
                if (!f) throw bad('Unknown file.');
                const paths = job.isZip ? [(strip ? f.segs.slice(1) : f.segs)]
                    : (Array.isArray(it.folders) && it.folders.length ? it.folders : ['']).slice(0, 20).map(d => cleanPath((d ? d + '/' : '') + f.segs[0]));
                for (const segs of paths) {
                    const key = segs.join('/');
                    if (chosen.has(key)) throw bad(`Two files go to the same place: ${key}`);
                    chosen.set(key, { ...f, segs });
                }
            }
            const del = job.isZip && b.deleteMissing === true;
            const plan = eng.buildPlan({ files: [...chosen.values()], wrapper: null }, x.remote, { stripWrapper: false, deleteMissing: del });
            // unticked files are still part of the ZIP: never delete them
            plan.deleted = plan.deleted.filter(p => !all.has(p));
            plan.pushCount = plan.added.length + plan.changed.length + plan.deleted.length;
            plan.tooMany = plan.pushCount > eng.MAX_PUSH_FILES;
            plans.push({ repo, repoType, branch: x.branch, head: x.head, plan });
            out.push({
                repo, repoType, branch: x.branch, unchanged: plan.unchanged, conflicts: plan.conflicts, lookalikes: plan.lookalikes,
                added: plan.added.map(f => f.path), changed: plan.changed.map(f => f.path), deleted: plan.deleted, tooMany: plan.tooMany
            });
        } catch (e) { out.push({ repo, repoType, error: e.message }); }
    }
    job.plans = { id: crypto.randomBytes(8).toString('hex'), provider, account: login, list: plans };
    return { provider, planId: job.plans.id, repos: out };
}));

router.post('/push', wrap(exclusive(async req => {
    const b = req.body || {}, job = jobs.get(req.uid);
    if (!job || !job.plans || job.plans.id !== b.planId) throw bad('Preview expired. Preview again.');
    const { provider, account: login, list: all } = job.plans;
    if (all.some(p => p.plan.deleted.length) && b.confirmDelete !== true) throw bad('Confirm the deletion first.');
    job.plans = null;                                  // one preview = one push
    const eng = engine(provider);
    const { token } = await account(provider, login);
    const list = all.filter(p => p.plan.pushCount && !p.plan.tooMany);
    const message = String(b.message || '').trim().slice(0, 500) || 'Update via web panel';
    const names = p => [...p.plan.added, ...p.plan.changed].map(x => x.path).concat(p.plan.deleted.map(d => 'DELETED ' + d));
    // saved BEFORE pushing, so a crash still leaves a record
    const log = await PushLog.create({
        userId: req.uid, provider, account: login, source: job.source, message,
        items: list.map(p => ({ repo: p.repo, repoType: p.repoType || undefined, branch: p.branch, status: 'pending', beforeTree: p.head.treeSha, files: names(p) }))
    });
    const state = Object.fromEntries(list.map(p => [targetLabel(provider, p.repo, p.repoType), { phase: 'waiting', done: 0, total: p.plan.pushCount }]));
    progress.set(req.uid, state);
    clearTimeout(job.timer);
    const results = [];
    try {
        await parallel(list, async (p, i) => {
            const label = targetLabel(provider, p.repo, p.repoType);
            let set;
            try {
                const head = provider === 'huggingface'
                    ? await hf.getHead(token, p.repo, p.branch, p.repoType)
                    : await gh.getHead(token, p.repo, p.branch);
                if (!head || head.commitSha !== p.head.commitSha) throw new Error('Repo changed since preview. Preview again.');
                const r = await eng.pushPlan({
                    token, repo: p.repo, repoType: p.repoType, branch: p.branch, head, plan: p.plan, message,
                    onProgress: x => Object.assign(state[label], x)
                });
                state[label].phase = 'done';
                results.push({ repo: p.repo, repoType: p.repoType, ok: true, url: r.url });
                set = { status: 'ok', url: r.url, afterTree: r.treeSha };
                notify(`🚀 Web push (${providerLabel(provider)}) by ${req.admin.email}\n${label} (${p.branch})\n${r.url}`);
            } catch (e) {
                state[label].phase = 'failed';
                results.push({ repo: p.repo, repoType: p.repoType, ok: false, error: e.message });
                set = { status: 'failed', error: e.message };
            }
            await PushLog.updateOne({ _id: log._id }, { $set: Object.fromEntries(Object.entries(set).map(([k, v]) => [`items.${i}.${k}`, v])) })
                .catch(e => console.error('[githubweb] log', e.message));
        });
    } finally { if (jobs.get(req.uid) === job) drop(req.uid); }   // wipes ZIP/files from memory
    return { provider, results };
})));

// ---- last 8 pushes (from DB) and revert across all repos ----
const recent = (uid, provider = 'github') => {
    const q = { userId: uid, 'items.status': 'ok' };
    if (provider === 'huggingface') q.provider = 'huggingface';
    else q.$or = [{ provider: 'github' }, { provider: { $exists: false } }];
    return PushLog.find(q).sort({ createdAt: -1 }).limit(8);
};
router.get('/pushes', wrap(async req => {
    const provider = getProvider(req);
    return {
        provider,
        pushes: (await recent(req.uid, provider)).map(l => ({
            id: String(l._id), at: l.createdAt, source: l.source, message: l.message,
            items: l.items.map(i => ({ repo: i.repo, repoType: i.repoType || null, status: i.status, url: i.url, files: i.files.length }))
        }))
    };
}));
// body: { provider, ids:[push ids], repos:[names] (optional = all), confirm }
router.post('/revert', wrap(exclusive(async req => {
    const b = req.body || {}, provider = getProvider(req), ids = Array.isArray(b.ids) ? b.ids.map(String) : [];
    const logs = (await recent(req.uid, provider)).filter(l => ids.includes(String(l._id)));   // newest first
    if (!ids.length || logs.length !== ids.length) throw bad('History changed. Open it again.');
    const only = Array.isArray(b.repos) ? new Set(b.repos.map(String)) : null;
    const groups = new Map();
    for (const log of logs) for (const it of log.items) {
        const lbl = targetLabel(provider, it.repo, it.repoType);
        if (it.status !== 'ok' || (only && !only.has(it.repo) && !only.has(lbl))) continue;
        const k = [log.account, it.repoType || '', it.repo, it.branch].join(' ');
        if (!groups.has(k)) groups.set(k, { account: log.account, repo: it.repo, repoType: it.repoType || null, branch: it.branch, list: [] });
        groups.get(k).list.push(it);
    }
    if (!groups.size) throw bad('Select at least one repo.');
    const state = {}, results = [];
    if (b.confirm === true) progress.set(req.uid, state);
    await parallel([...groups.values()], async g => {
        const lbl = targetLabel(provider, g.repo, g.repoType);
        const s = state[lbl] = { phase: 'commit', done: 0, total: 1 };
        try {
            const { token } = await account(provider, g.account);
            if (provider === 'huggingface') {
                const rt = hf.normalizeRepoType(g.repoType);
                const head = await hf.getHead(token, g.repo, g.branch, rt);
                if (!head) throw new Error('Branch not found.');
                const files = async sha => (await hf.getRemoteTree(token, g.repo, sha, rt)).files;
                const steps = [];
                for (const it of g.list) steps.push({ paths: it.files.map(p => p.replace(/^DELETED /, '')), before: await files(it.beforeTree), after: await files(it.afterTree), beforeRev: it.beforeTree });
                const plan = hf.planRevert(await files(head.treeSha), steps);
                if (plan.conflicts.length) throw new Error(`Changed later, revert the newer push first: ${plan.conflicts.slice(0, 5).join(', ')}`);
                if (b.confirm !== true) return results.push({ repo: g.repo, repoType: rt, ok: true, info: `${plan.entries.length} file(s) revert होतील` });
                const r = plan.entries.length ? await hf.commitEntries({ token, repo: g.repo, repoType: rt, branch: g.branch, head, entries: plan.entries, message: 'Revert push via web panel' }) : {};
                for (const it of g.list) { it.status = 'reverted'; it.revertUrl = r.url; it.revertedAt = new Date(); }
                s.phase = 'done'; s.done = 1;
                results.push({ repo: g.repo, repoType: rt, ok: true, url: r.url, info: 'आधीच जुन्या स्थितीत' });
            } else {
                const head = await gh.getHead(token, g.repo, g.branch);
                if (!head) throw new Error('Branch not found.');
                const files = async sha => (await gh.getRemoteTree(token, g.repo, sha)).files;
                const steps = [];
                for (const it of g.list) steps.push({ paths: it.files.map(p => p.replace(/^DELETED /, '')), before: await files(it.beforeTree), after: await files(it.afterTree) });
                const plan = gh.planRevert(await files(head.treeSha), steps);
                if (plan.conflicts.length) throw new Error(`Changed later, revert the newer push first: ${plan.conflicts.slice(0, 5).join(', ')}`);
                if (b.confirm !== true) return results.push({ repo: g.repo, ok: true, info: `${plan.entries.length} file(s) revert होतील` });
                const r = plan.entries.length ? await gh.commitEntries({ token, repo: g.repo, branch: g.branch, head, entries: plan.entries, message: 'Revert push via web panel' }) : {};
                for (const it of g.list) { it.status = 'reverted'; it.revertUrl = r.url; it.revertedAt = new Date(); }
                s.phase = 'done'; s.done = 1;
                results.push({ repo: g.repo, ok: true, url: r.url, info: 'आधीच जुन्या स्थितीत' });
            }
        } catch (e) { s.phase = 'failed'; results.push({ repo: g.repo, repoType: g.repoType, ok: false, error: e.message }); }
    });
    if (b.confirm === true) {
        for (const log of logs) await log.save();
        notify(`⏪ ${req.admin.email} reverted (${providerLabel(provider)})\n${results.map(r => `${r.ok ? '✅' : '❌'} ${targetLabel(provider, r.repo, r.repoType)}`).join('\n')}`);
    }
    return { provider, results };
})));

router.get('/history', wrap(async req => {
    const provider = getProvider(req);
    const { token } = await account(provider, req.query.account), repo = repoName(req.query.repo);
    if (provider === 'huggingface') {
        const rt = hf.normalizeRepoType(req.query.repoType);
        const branch = req.query.branch || (await hf.getRepo(token, repo, rt)).default_branch || 'main';
        return { provider, repoType: rt, commits: await hf.listCommits(token, repo, branch, 6, rt) };
    }
    const branch = req.query.branch || (await gh.getRepo(token, repo)).default_branch;
    return { provider, commits: await gh.listCommits(token, repo, branch, 6) };
}));
// without confirm:true -> preview only
router.post('/restore', wrap(async req => {
    const b = req.body || {}, provider = getProvider(req), { token } = await account(provider, b.account), repo = repoName(b.repo), n = Number(b.n);
    if (provider === 'huggingface') {
        const rt = hf.normalizeRepoType(b.repoType);
        const commits = await hf.listCommits(token, repo, b.branch, 6, rt);
        if (!Number.isInteger(n) || n < 1 || n > 5 || !commits[n]) throw bad('Cannot undo that many commits.');
        if (commits[0].sha !== b.expected) throw bad('Branch changed. Open history again.');
        const head = await hf.getHead(token, repo, b.branch, rt);
        if (!head || head.commitSha !== b.expected) throw bad('Branch changed. Open history again.');
        if (b.confirm !== true) {
            const d = hf.diffTrees(await hf.getRemoteTree(token, repo, head.treeSha, rt), await hf.getRemoteTree(token, repo, commits[n].tree, rt));
            return { reverted: d.reverted, restored: d.restored, removed: d.removed };
        }
        const r = await hf.restoreToTree({ token, repo, repoType: rt, branch: b.branch, head, treeSha: commits[n].tree, message: `Restore: undo last ${n} commit(s) via web panel` });
        notify(`⏪ ${req.admin.email} undid ${n} commit(s) on Hugging Face ${rt}:${repo} (${b.branch})\n${r.url}`);
        return { url: r.url };
    }
    const commits = await gh.listCommits(token, repo, b.branch, 6);
    if (!Number.isInteger(n) || n < 1 || n > 5 || !commits[n]) throw bad('Cannot undo that many commits.');
    if (commits[0].sha !== b.expected) throw bad('Branch changed. Open history again.');
    const head = await gh.getHead(token, repo, b.branch);
    if (!head || head.commitSha !== b.expected) throw bad('Branch changed. Open history again.');
    if (b.confirm !== true) {
        const d = gh.diffTrees(await gh.getRemoteTree(token, repo, head.treeSha), await gh.getRemoteTree(token, repo, commits[n].tree));
        return { reverted: d.reverted, restored: d.restored, removed: d.removed };
    }
    const r = await gh.restoreToTree({ token, repo, branch: b.branch, head, treeSha: commits[n].tree, message: `Restore: undo last ${n} commit(s) via web panel` });
    notify(`⏪ ${req.admin.email} undid ${n} commit(s) on ${repo} (${b.branch})\n${r.url}`);
    return { url: r.url };
}));


const safeFileName = s => String(s || 'download').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'download';

// Download full Hugging Face repo or selected multiple files as a ZIP archive
router.post('/download-zip', async (req, res) => {
    try {
        const b = req.body || {}, provider = getProvider(req);
        if (provider !== 'huggingface') throw bad('ZIP download is supported for Hugging Face repos.');
        const { token } = await account(provider, b.account);
        const repo = repoName(b.repo);
        const rt = hf.normalizeRepoType(b.repoType);
        const branch = String(b.branch || 'main').trim() || 'main';
        const paths = Array.isArray(b.paths) && b.paths.length ? b.paths.map(String) : null;
        const { buffer: zipBuf } = await hf.downloadZip({ token, repo, repoType: rt, branch, paths });
        const shortRepo = repo.split('/').pop();
        const suffix = paths ? `files-${paths.length}` : branch;
        const fname = `${safeFileName(shortRepo)}-${safeFileName(suffix)}.zip`;
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        res.setHeader('Content-Length', zipBuf.length);
        res.send(zipBuf);
    } catch (e) {
        if (!e.safe && !e.isGitHub && !e.isHF) console.error('[githubweb] download-zip', e.message);
        res.status(e.safe ? e.status : 400).json({ success: false, message: e.safe || e.isGitHub || e.isHF ? e.message : 'Download failed' });
    }
});

// Download a single file directly from a Hugging Face repo (used for single or multi-file direct downloads)
router.post('/download-file', async (req, res) => {
    try {
        const b = req.body || {}, provider = getProvider(req);
        if (provider !== 'huggingface') throw bad('File download is supported for Hugging Face repos.');
        const { token } = await account(provider, b.account);
        const repo = repoName(b.repo);
        const rt = hf.normalizeRepoType(b.repoType);
        const branch = String(b.branch || 'main').trim() || 'main';
        const filePath = cleanPath(b.path || '').join('/');
        const buf = await hf.fetchResolvedFile(token, repo, branch, filePath, rt);
        const baseName = filePath.split('/').pop() || 'file';
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName(baseName)}"`);
        res.setHeader('Content-Length', buf.length);
        res.send(buf);
    } catch (e) {
        if (!e.safe && !e.isGitHub && !e.isHF) console.error('[githubweb] download-file', e.message);
        res.status(e.safe ? e.status : 400).json({ success: false, message: e.safe || e.isGitHub || e.isHF ? e.message : 'Download failed' });
    }
});

module.exports = router;
