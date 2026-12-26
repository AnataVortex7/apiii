'use strict';
// Hugging Face Hub push engine (Spaces, Models, Datasets) for the web admin panel.
//
//   getUser()       verifies token via /api/whoami-v2
//   listRepos()     lists writable Spaces, Models, and Datasets for the user + orgs
//   getRemoteTree() lists files/dirs recursively (git blob sha1 + LFS sha256)
//   buildPlan()     compares uploaded files with remote tree -> added / changed / unchanged / deleted
//   pushPlan()      preupload -> optional Git LFS upload -> single atomic NDJSON commit
//   listCommits()   commit history for Undo / Restore
//   restoreToTree() restores a branch to an older commit via one NDJSON commit
//   planRevert()    computes per-file revert entries from PushLog history
//   commitRevert()  commits reverted files in one atomic NDJSON commit

const crypto = require('crypto');
const axios = require('axios');
const AdmZip = require('adm-zip');
const gh = require('./githubPush');

const API = () => (process.env.HF_API_URL || 'https://huggingface.co').replace(/\/+$/, '');
const MAX_PUSH_FILES = parseInt(process.env.HF_PUSH_MAX_FILES || process.env.GITHUB_PUSH_MAX_FILES, 10) || 5000;
const PREUPLOAD_BATCH = 256;
const LFS_CONCURRENCY = 4;
const MAX_DOWNLOAD_BYTES = parseInt(process.env.HF_DOWNLOAD_MAX_BYTES, 10) || 150 * 1024 * 1024;
const SETTING_KEY = 'hfPushAccounts';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tick = () => new Promise(r => setImmediate(r));
const encPath = p => String(p).split('/').map(encodeURIComponent).join('/');
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

function normalizeRepoType(t) {
    const v = String(t || 'space').toLowerCase().trim();
    if (v === 'space' || v === 'spaces') return 'space';
    if (v === 'model' || v === 'models') return 'model';
    if (v === 'dataset' || v === 'datasets') return 'dataset';
    throw Object.assign(new Error('Invalid Hugging Face repo type. Use space, model, or dataset.'), { status: 400, safe: true });
}

function typePath(repoType) {
    const t = normalizeRepoType(repoType);
    return t === 'space' ? 'spaces' : t === 'dataset' ? 'datasets' : 'models';
}

function webPrefix(repoType) {
    const t = normalizeRepoType(repoType);
    return t === 'space' ? 'spaces/' : t === 'dataset' ? 'datasets/' : '';
}

function commitUrl(repo, repoType, commitSha) {
    return `${API()}/${webPrefix(repoType)}${repo}/commit/${commitSha}`;
}

// ---------------------------------------------------------------------------------------------
// Encrypted token storage in MongoDB (same AES-256-GCM pattern as githubPushBot.js)
// ---------------------------------------------------------------------------------------------
function keyBytes() {
    return crypto.createHash('sha256')
        .update(String(process.env.HF_TOKEN_SECRET || process.env.GITHUB_TOKEN_SECRET || process.env.SETTINGS_SECRET || process.env.JWT_SECRET || process.env.TELEGRAM_BOT_TOKENS || 'mpscpyq-github-push'))
        .digest();
}

function encrypt(plain) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join('.');
}

function decrypt(blob) {
    try {
        const [iv, tag, ct] = String(blob).split('.').map(p => Buffer.from(p, 'base64'));
        const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), iv);
        d.setAuthTag(tag);
        return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch (e) { return null; }
}

function mongoStore() {
    const AppSetting = require('../models/AppSetting');
    const readRows = async () => {
        const row = await AppSetting.findOne({ key: SETTING_KEY }).lean();
        if (row && row.value && Array.isArray(row.value.accounts)) return row.value.accounts;
        return [];
    };
    const writeRows = rows => AppSetting.updateOne({ key: SETTING_KEY }, { $set: { value: { accounts: rows } } }, { upsert: true });
    return {
        async list() {
            const out = [];
            for (const r of await readRows()) {
                const token = decrypt(r.enc);
                if (token) out.push({ login: r.login, token });
            }
            return out;
        },
        async upsert(login, token) {
            const rows = (await readRows()).filter(r => r.login.toLowerCase() !== login.toLowerCase());
            rows.push({ login, enc: encrypt(token) });
            await writeRows(rows);
        },
        async remove(login) {
            await writeRows((await readRows()).filter(r => r.login.toLowerCase() !== login.toLowerCase()));
        }
    };
}

// ---------------------------------------------------------------------------------------------
// Hugging Face Hub HTTP helper (auth, retries on rate limits / 5xx, readable errors)
// ---------------------------------------------------------------------------------------------
function hfError(res, token) {
    let apiMsg = '';
    if (res.data) {
        if (typeof res.data === 'string') apiMsg = res.data.slice(0, 300);
        else if (Buffer.isBuffer(res.data)) apiMsg = res.data.toString('utf8').slice(0, 300);
        else apiMsg = String(res.data.error || res.data.message || '');
    }
    let msg;
    if (res.status === 401) msg = 'Hugging Face token is invalid or expired.';
    else if (res.status === 403) msg = `Hugging Face refused (403). Make sure the token has Write access to this repo. ${apiMsg}`;
    else if (res.status === 404) msg = `Not found (404). The repo/branch does not exist or this token cannot see it. ${apiMsg}`;
    else if (res.status === 412) msg = `Branch changed on Hugging Face since preview. Preview again. ${apiMsg}`;
    else if (res.status === 422 || res.status === 400) msg = `Hugging Face rejected the request (${res.status}): ${apiMsg}`;
    else msg = `Hugging Face error ${res.status}: ${apiMsg}`;
    const safeMsg = token ? String(msg).split(token).join('***').trim() : String(msg).trim();
    const err = new Error(safeMsg);
    err.status = res.status;
    err.isHF = true;
    err.isGitHub = true; // surfaced safely by githubweb.js wrap()
    err.apiMessage = apiMsg;
    return err;
}

async function request(token, method, path, data, extra = {}) {
    const url = /^https?:/i.test(path) ? path : API() + path;
    const MAX_TRIES = 5;
    let lastErr;
    const headers = {
        'User-Agent': 'mpscpyq-admin-panel',
        ...(extra.headers || {})
    };
    if (token && !extra.noAuth) headers.Authorization = `Bearer ${token}`;

    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
        let res;
        try {
            res = await axios({
                method, url, data, headers,
                responseType: extra.responseType || 'json',
                maxRedirects: extra.maxRedirects !== undefined ? extra.maxRedirects : 5,
                timeout: extra.timeout || 90000,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
                validateStatus: () => true
            });
        } catch (e) {
            const safe = token ? String(e.code || e.message).split(token).join('***') : String(e.code || e.message);
            lastErr = new Error(`Network error talking to Hugging Face: ${safe}`);
            if (attempt < MAX_TRIES) { await sleep(1500 * attempt); continue; }
            throw lastErr;
        }
        if (res.status >= 200 && res.status < 300) return res;
        if (extra.allowRedirect && res.status >= 300 && res.status < 400) return res;

        const h = res.headers || {};
        if ((res.status === 429 || res.status >= 500) && attempt < MAX_TRIES) {
            let wait = h['retry-after'] ? parseInt(h['retry-after'], 10) * 1000 : 0;
            if (!wait || isNaN(wait)) wait = Math.min(60000, 2000 * 2 ** attempt);
            await sleep(Math.min(wait, 120000));
            continue;
        }
        throw hfError(res, token);
    }
    throw lastErr || new Error('Hugging Face request failed');
}

// ---------------------------------------------------------------------------------------------
// Account / repo / branch / tree queries
// ---------------------------------------------------------------------------------------------
async function getUser(token) {
    const res = await request(token, 'GET', '/api/whoami-v2');
    const d = res.data || {};
    if (!d.name) throw Object.assign(new Error('Could not read Hugging Face username for this token.'), { status: 400, isHF: true, isGitHub: true });
    const orgs = Array.isArray(d.orgs) ? d.orgs.map(o => ({ name: o.name, role: o.roleInOrg || '' })) : [];
    const role = (d.auth && d.auth.accessToken && d.auth.accessToken.role) || null;
    return { login: d.name, orgs, role };
}

// Lists writable Spaces, Models, and Datasets owned by the user or their writable organizations.
async function listRepos(token) {
    const user = await getUser(token);
    const authors = [user.login];
    for (const o of user.orgs || []) {
        const r = String(o.role || '').toLowerCase();
        if (o.name && (!r || r === 'admin' || r === 'write' || r === 'contributor')) {
            if (!authors.includes(o.name)) authors.push(o.name);
        }
    }

    const types = [
        { repo_type: 'space', ep: '/api/spaces' },
        { repo_type: 'model', ep: '/api/models' },
        { repo_type: 'dataset', ep: '/api/datasets' }
    ];

    const seen = new Map();
    await Promise.all(authors.flatMap(author => types.map(async ({ repo_type, ep }) => {
        try {
            const res = await request(token, 'GET', `${ep}?author=${encodeURIComponent(author)}&limit=100&sort=lastModified&direction=-1`);
            const rows = Array.isArray(res.data) ? res.data : [];
            for (const r of rows) {
                const id = r.id || r.modelId;
                if (!id || r.disabled) continue;
                const key = `${repo_type}:${id}`;
                if (!seen.has(key)) {
                    seen.set(key, {
                        full_name: id,
                        repo_type,
                        private: !!r.private,
                        default_branch: 'main',
                        sdk: r.sdk || null,
                        lastModified: r.lastModified || ''
                    });
                }
            }
        } catch (e) {
            // Ignore per-org permission 403/404 when a fine-grained token doesn't have access to one org/type
            if (e.status !== 403 && e.status !== 404) throw e;
        }
    })));

    return [...seen.values()].sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)) || a.full_name.localeCompare(b.full_name));
}

async function getRepo(token, fullName, repoType = 'space') {
    const res = await request(token, 'GET', `/api/${typePath(repoType)}/${encPath(fullName)}`);
    return { ...(res.data || {}), default_branch: (res.data && res.data.default_branch) || 'main', repo_type: normalizeRepoType(repoType) };
}

async function listBranches(token, fullName, repoType = 'space', defaultBranch = 'main') {
    const out = [];
    try {
        const res = await request(token, 'GET', `/api/${typePath(repoType)}/${encPath(fullName)}/refs`);
        const branches = (res.data && Array.isArray(res.data.branches)) ? res.data.branches : [];
        for (const b of branches) if (b && b.name) out.push(b.name);
    } catch (e) {
        if (e.status !== 404) throw e;
    }
    if (!out.length) out.push(defaultBranch || 'main');
    if (defaultBranch) {
        const i = out.indexOf(defaultBranch);
        if (i > 0) { out.splice(i, 1); out.unshift(defaultBranch); }
    }
    return out;
}

async function getHead(token, fullName, branch = 'main', repoType = 'space') {
    let res;
    try {
        res = await request(token, 'GET', `/api/${typePath(repoType)}/${encPath(fullName)}/commits/${encPath(branch)}?limit=1`);
    } catch (e) {
        if (e.status === 404) return null;
        throw e;
    }
    const rows = Array.isArray(res.data) ? res.data : [];
    if (!rows.length || !rows[0].id) return null;
    return { commitSha: rows[0].id, treeSha: rows[0].id };
}

function parseNextLink(linkHeader) {
    if (!linkHeader) return null;
    const m = String(linkHeader).match(/<([^>]+)>;\s*rel="next"/i);
    return m ? m[1] : null;
}

// -> { files: Map(path -> {sha, lfsSha256, size, mode}), dirs: Set, truncated }
async function getRemoteTree(token, fullName, revision = 'main', repoType = 'space') {
    const files = new Map();
    const dirs = new Set();
    let nextUrl = `/api/${typePath(repoType)}/${encPath(fullName)}/tree/${encPath(revision)}?recursive=true`;
    let pages = 0;

    while (nextUrl && pages < 20) {
        pages++;
        const res = await request(token, 'GET', nextUrl);
        const rows = Array.isArray(res.data) ? res.data : [];
        for (const t of rows) {
            if (!t || !t.path) continue;
            if (t.type === 'file') {
                files.set(t.path, {
                    sha: t.oid || '',
                    lfsSha256: (t.lfs && t.lfs.oid) || null,
                    size: (t.lfs && t.lfs.size) || t.size || 0,
                    mode: '100644'
                });
                const parts = t.path.split('/');
                for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
            } else if (t.type === 'directory') {
                dirs.add(t.path);
            }
        }
        nextUrl = parseNextLink(res.headers && res.headers.link);
    }

    return { files, dirs, truncated: !!nextUrl };
}

// ---------------------------------------------------------------------------------------------
// Plan = what the push will do (supports both regular git blob sha1 and LFS sha256)
// ---------------------------------------------------------------------------------------------
function ensureSha256(f) {
    if (!f.sha256) f.sha256 = sha256Hex(f.entry.getData());
    return f.sha256;
}

function buildPlan(parsed, remote, { stripWrapper = true, deleteMissing = false } = {}) {
    const strip = !!(stripWrapper && parsed.wrapper);
    const added = [];
    const changed = [];
    let unchanged = 0;
    const zipPaths = new Set();
    const conflicts = [];

    for (const f of parsed.files) {
        const path = (strip ? f.segs.slice(1) : f.segs).join('/');
        zipPaths.add(path);
        const r = remote.files.get(path);

        if (remote.dirs.has(path)) { conflicts.push(`${path} (is a folder in the repo)`); continue; }
        if (!r) {
            const parts = path.split('/');
            let clash = null;
            for (let i = 1; i < parts.length; i++) {
                const prefix = parts.slice(0, i).join('/');
                if (remote.files.has(prefix)) { clash = prefix; break; }
            }
            if (clash) { conflicts.push(`${path} (${clash} is a file in the repo)`); continue; }
            added.push({ path, size: f.size, file: f, mode: f.exec ? '100755' : '100644' });
        } else {
            const same = r.lfsSha256 ? (r.lfsSha256 === ensureSha256(f)) : (r.sha === f.sha);
            if (same) unchanged++;
            else changed.push({ path, size: f.size, file: f, mode: '100644' });
        }
    }

    const byName = new Map();
    for (const p of remote.files.keys()) {
        const n = p.split('/').pop();
        if (!byName.has(n)) byName.set(n, []);
        byName.get(n).push(p);
    }
    const lookalikes = [];
    for (const a of added) {
        const others = byName.get(a.path.split('/').pop());
        if (others && others.length) lookalikes.push({ path: a.path, similar: others.slice(0, 3) });
    }

    const missing = [];
    for (const p of remote.files.keys()) if (!zipPaths.has(p)) missing.push(p);
    const deleted = deleteMissing ? missing : [];
    const pushCount = added.length + changed.length + deleted.length;

    return {
        strip, added, changed, unchanged, deleted,
        remoteOnly: missing.length,
        conflicts,
        lookalikes,
        pushCount,
        tooMany: pushCount > MAX_PUSH_FILES
    };
}

// ---------------------------------------------------------------------------------------------
// Push: preupload -> LFS batch upload (if needed) -> single atomic NDJSON commit
// ---------------------------------------------------------------------------------------------
async function runPool(items, concurrency, worker) {
    let next = 0;
    let failed = false;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (!failed) {
            const i = next++;
            if (i >= items.length) return;
            try { await worker(items[i], i); }
            catch (e) { failed = true; throw e; }
        }
    });
    await Promise.all(runners);
}

async function uploadLfsObjects(token, repo, repoType, lfsItems, onItemDone) {
    if (!lfsItems.length) return;
    const byOid = new Map();
    for (const it of lfsItems) {
        if (!byOid.has(it.sha256)) byOid.set(it.sha256, it);
    }
    const objects = [...byOid.values()].map(it => ({ oid: it.sha256, size: it.size }));
    const batchPath = `/${webPrefix(repoType)}${encPath(repo)}.git/info/lfs/objects/batch`;
    const batchRes = await request(token, 'POST', batchPath, {
        operation: 'upload',
        transfers: ['basic', 'multipart'],
        objects,
        hash_algo: 'sha256'
    }, {
        headers: {
            Accept: 'application/vnd.git-lfs+json',
            'Content-Type': 'application/vnd.git-lfs+json'
        }
    });

    const respObjs = (batchRes.data && Array.isArray(batchRes.data.objects)) ? batchRes.data.objects : [];
    const objMap = new Map(respObjs.map(o => [o.oid, o]));

    await runPool([...byOid.values()], LFS_CONCURRENCY, async it => {
        const obj = objMap.get(it.sha256);
        if (obj && obj.error) throw Object.assign(new Error(`LFS error for ${it.path}: ${obj.error.message || obj.error.code}`), { isHF: true, isGitHub: true });
        const actions = obj && obj.actions;
        if (actions && actions.upload) {
            const data = it.file.entry.getData();
            const hdr = actions.upload.header || {};
            if (hdr.chunk_size) {
                const chunkSize = parseInt(hdr.chunk_size, 10);
                const parts = [];
                let partNum = 1;
                for (let offset = 0; offset < data.length; offset += chunkSize, partNum++) {
                    const partUrl = hdr[String(partNum)];
                    if (!partUrl) throw new Error(`Missing multipart URL for part ${partNum}`);
                    const slice = data.subarray(offset, Math.min(offset + chunkSize, data.length));
                    const putRes = await request(null, 'PUT', partUrl, slice, { noAuth: true, headers: { 'Content-Type': 'application/octet-stream' } });
                    const etag = (putRes.headers && (putRes.headers.etag || putRes.headers.ETag) || '').replace(/^"|"$/g, '');
                    parts.push({ partNumber: partNum, etag });
                }
                await request(null, 'POST', actions.upload.href, { oid: it.sha256, parts }, {
                    noAuth: true,
                    headers: { 'Content-Type': 'application/json' }
                });
            } else {
                await request(null, 'PUT', actions.upload.href, data, {
                    noAuth: true,
                    headers: { 'Content-Type': 'application/octet-stream', ...hdr }
                });
            }
        }
        if (actions && actions.verify) {
            await request(token, 'POST', actions.verify.href, { oid: it.sha256, size: it.size }, {
                headers: { 'Content-Type': 'application/json', ...(actions.verify.header || {}) }
            });
        }
        if (onItemDone) onItemDone(it);
    });
}

async function sendNdjsonCommit({ token, repo, repoType, branch, parentCommit, message, ops }) {
    const lines = String(message || 'Update via web panel').trim().split('\n');
    const summary = (lines[0] || 'Update via web panel').slice(0, 200);
    const description = lines.slice(1).join('\n').trim();
    const headerVal = { summary, description };
    if (parentCommit) headerVal.parentCommit = parentCommit;

    const payload = [
        JSON.stringify({ key: 'header', value: headerVal }),
        ...ops.map(op => JSON.stringify(op))
    ].join('\n');

    const res = await request(token, 'POST', `/api/${typePath(repoType)}/${encPath(repo)}/commit/${encPath(branch)}`, payload, {
        headers: { 'Content-Type': 'application/x-ndjson' },
        timeout: 180000
    });
    const d = res.data || {};
    const commitSha = d.commitOid || (d.commitUrl ? String(d.commitUrl).split('/').pop() : '');
    const url = d.commitUrl || (commitSha ? commitUrl(repo, repoType, commitSha) : `${API()}/${webPrefix(repoType)}${repo}`);
    return { commitSha, treeSha: commitSha, url };
}

async function pushPlan({ token, repo, repoType = 'space', branch = 'main', head, plan, message, onProgress }) {
    const progress = (phase, done, total) => { if (onProgress) { try { onProgress({ phase, done, total }); } catch (e) {} } };
    const toPush = [...plan.added, ...plan.changed];
    const total = toPush.length + plan.deleted.length;
    if (!total) throw new Error('Nothing to push.');
    if (total > MAX_PUSH_FILES) throw new Error(`Too many files for one commit (${total} > ${MAX_PUSH_FILES}).`);

    let done = 0;
    progress('upload', done, total);

    // 1) Preupload check to discover which files need LFS vs regular git commit
    const uploadModes = new Map();
    for (let i = 0; i < toPush.length; i += PREUPLOAD_BATCH) {
        const batch = toPush.slice(i, i + PREUPLOAD_BATCH);
        const filesPayload = batch.map(it => {
            const data = it.file.entry.getData();
            return {
                path: it.path,
                size: data.length,
                sample: data.subarray(0, 512).toString('base64')
            };
        });
        const pre = await request(token, 'POST', `/api/${typePath(repoType)}/${encPath(repo)}/preupload/${encPath(branch)}`, { files: filesPayload });
        const rows = (pre.data && Array.isArray(pre.data.files)) ? pre.data.files : [];
        for (const r of rows) uploadModes.set(r.path, r.uploadMode || 'regular');
    }

    const regularItems = [];
    const lfsItems = [];
    for (const it of toPush) {
        if (uploadModes.get(it.path) === 'lfs') {
            lfsItems.push({ ...it, sha256: ensureSha256(it.file) });
        } else {
            regularItems.push(it);
        }
    }

    // 2) Upload LFS blobs if any
    if (lfsItems.length) {
        await uploadLfsObjects(token, repo, repoType, lfsItems, () => {
            progress('upload', ++done, total);
        });
    }

    // 3) Build NDJSON operations
    const ops = [];
    for (const it of regularItems) {
        const data = it.file.entry.getData();
        ops.push({
            key: 'file',
            value: { path: it.path, content: data.toString('base64'), encoding: 'base64' }
        });
        progress('upload', ++done, total);
        if (done % 100 === 0) await tick();
    }
    for (const it of lfsItems) {
        ops.push({
            key: 'lfsFile',
            value: { path: it.path, algo: 'sha256', oid: it.sha256, size: it.size }
        });
    }
    for (const p of plan.deleted) {
        ops.push({ key: 'deletedFile', value: { path: p } });
        progress('upload', ++done, total);
    }

    // 4) Single atomic commit
    progress('commit', total, total);
    const r = await sendNdjsonCommit({
        token, repo, repoType, branch,
        parentCommit: head && head.commitSha,
        message, ops
    });
    return { ...r, files: total };
}

// ---------------------------------------------------------------------------------------------
// History, Restore ("undo last N commits") & Revert (from PushLog)
// ---------------------------------------------------------------------------------------------
async function listCommits(token, fullName, branch = 'main', count = 6, repoType = 'space') {
    const res = await request(token, 'GET', `/api/${typePath(repoType)}/${encPath(fullName)}/commits/${encPath(branch)}?limit=${count}`);
    return (Array.isArray(res.data) ? res.data : []).map(c => ({
        sha: c.id,
        message: String(c.title || c.message || '').split('\n')[0],
        date: c.date || null,
        author: (Array.isArray(c.authors) && c.authors[0] && (c.authors[0].user || c.authors[0].name)) || '?',
        tree: c.id
    }));
}

function sameEntry(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.lfsSha256 || b.lfsSha256) return a.lfsSha256 === b.lfsSha256;
    return a.sha === b.sha;
}

function diffTrees(current, target) {
    const reverted = [];
    const restored = [];
    const removed = [];
    let same = 0;
    for (const [p, t] of target.files) {
        const c = current.files.get(p);
        if (!c) restored.push(p);
        else if (!sameEntry(c, t)) reverted.push(p);
        else same++;
    }
    for (const p of current.files.keys()) if (!target.files.has(p)) removed.push(p);
    return { reverted, restored, removed, same };
}

async function fetchRawFile(token, fullName, revision, filePath, repoType = 'space') {
    const res = await request(token, 'GET', `/${webPrefix(repoType)}${encPath(fullName)}/raw/${encPath(revision)}/${encPath(filePath)}`, undefined, {
        responseType: 'arraybuffer'
    });
    return Buffer.from(res.data);
}

// Downloads actual file bytes (both regular git files and LFS files) via /resolve/,
// stripping Authorization when redirected to a cross-origin presigned CDN/S3 URL.
async function fetchResolvedFile(token, fullName, revision, filePath, repoType = 'space') {
    const baseOrigin = new URL(API()).origin;
    let url = `${API()}/${webPrefix(repoType)}${encPath(fullName)}/resolve/${encPath(revision)}/${encPath(filePath)}`;
    for (let hop = 0; hop < 6; hop++) {
        const sameOrigin = new URL(url).origin === baseOrigin;
        const res = await request(sameOrigin ? token : null, 'GET', url, undefined, {
            noAuth: !sameOrigin,
            responseType: 'arraybuffer',
            maxRedirects: 0,
            allowRedirect: true,
            timeout: 180000
        });
        if (res.status >= 300 && res.status < 400 && res.headers && res.headers.location) {
            url = new URL(res.headers.location, url).toString();
            continue;
        }
        return Buffer.from(res.data);
    }
    throw Object.assign(new Error(`Too many redirects downloading ${filePath}`), { isHF: true, isGitHub: true });
}

async function downloadZip({ token, repo, repoType = 'space', branch = 'main', paths = null, maxBytes = MAX_DOWNLOAD_BYTES }) {
    const rt = normalizeRepoType(repoType);
    const remote = await getRemoteTree(token, repo, branch, rt);
    let targetPaths;
    if (Array.isArray(paths) && paths.length) {
        targetPaths = [];
        const seen = new Set();
        for (const raw of paths) {
            const p = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
            if (!p || p.split('/').includes('..')) throw Object.assign(new Error(`Invalid file path: ${raw}`), { status: 400, safe: true });
            if (!remote.files.has(p)) throw Object.assign(new Error(`File not found in repo: ${p}`), { status: 404, safe: true });
            if (!seen.has(p)) { seen.add(p); targetPaths.push(p); }
        }
    } else {
        targetPaths = [...remote.files.keys()];
    }
    if (!targetPaths.length) throw Object.assign(new Error('No files to download.'), { status: 400, safe: true });

    let totalBytes = 0;
    for (const p of targetPaths) totalBytes += (remote.files.get(p).size || 0);
    if (totalBytes > maxBytes) {
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        const lim = Math.round(maxBytes / (1024 * 1024));
        throw Object.assign(new Error(`Selected files are too large (${mb} MB > ${lim} MB limit). Select fewer files to download.`), { status: 413, safe: true });
    }

    const zip = new AdmZip();
    const fetched = [];
    await runPool(targetPaths, LFS_CONCURRENCY, async p => {
        const buf = await fetchResolvedFile(token, repo, branch, p, rt);
        fetched.push({ path: p, buf });
    });
    for (const item of fetched) zip.addFile(item.path, item.buf);
    return { buffer: zip.toBuffer(), count: fetched.length, totalBytes };
}

async function buildOpsFromEntries({ token, repo, repoType, entries }) {
    const ops = [];
    const regularToFetch = [];
    for (const item of entries) {
        if (!item.entry) {
            ops.push({ key: 'deletedFile', value: { path: item.path } });
        } else if (item.entry.lfsSha256) {
            ops.push({
                key: 'lfsFile',
                value: { path: item.path, algo: 'sha256', oid: item.entry.lfsSha256, size: item.entry.size }
            });
        } else {
            regularToFetch.push(item);
        }
    }
    await runPool(regularToFetch, LFS_CONCURRENCY, async item => {
        const buf = await fetchRawFile(token, repo, item.revision, item.path, repoType);
        ops.push({
            key: 'file',
            value: { path: item.path, content: buf.toString('base64'), encoding: 'base64' }
        });
    });
    return ops;
}

async function restoreToTree({ token, repo, repoType = 'space', branch = 'main', head, treeSha, message }) {
    const current = await getRemoteTree(token, repo, head.treeSha, repoType);
    const target = await getRemoteTree(token, repo, treeSha, repoType);
    const d = diffTrees(current, target);
    const entries = [
        ...d.reverted.map(p => ({ path: p, revision: treeSha, entry: target.files.get(p) })),
        ...d.restored.map(p => ({ path: p, revision: treeSha, entry: target.files.get(p) })),
        ...d.removed.map(p => ({ path: p, revision: null, entry: null }))
    ];
    if (!entries.length) return { commitSha: head.commitSha, url: commitUrl(repo, repoType, head.commitSha) };
    const ops = await buildOpsFromEntries({ token, repo, repoType, entries });
    return sendNdjsonCommit({ token, repo, repoType, branch, parentCommit: head.commitSha, message, ops });
}

// Undo only the files of the chosen pushes. steps = newest first: [{ paths, before, after, beforeRev }]
function planRevert(current, steps) {
    const now = new Map(current), changes = new Map(), conflicts = new Set();
    for (const { paths, before, after, beforeRev } of steps) for (const p of paths) {
        const b = before.get(p), c = now.get(p);
        if (sameEntry(c, b)) continue;
        if (!sameEntry(c, after.get(p))) { conflicts.add(p); continue; }
        if (b) now.set(p, b); else now.delete(p);
        changes.set(p, { path: p, revision: b ? beforeRev : null, entry: b || null });
    }
    return { entries: [...changes.values()], conflicts: [...conflicts] };
}

async function commitEntries({ token, repo, repoType = 'space', branch = 'main', head, entries, message }) {
    if (!entries.length) return {};
    const ops = await buildOpsFromEntries({ token, repo, repoType, entries });
    return sendNdjsonCommit({ token, repo, repoType, branch, parentCommit: head.commitSha, message, ops });
}

module.exports = {
    MAX_PUSH_FILES,
    normalizeRepoType,
    typePath,
    webPrefix,
    commitUrl,
    sha256Hex,
    mongoStore,
    getUser,
    listRepos,
    getRepo,
    listBranches,
    getHead,
    getRemoteTree,
    parseZip: gh.parseZip,
    suggestStrip: gh.suggestStrip,
    gitBlobSha: gh.gitBlobSha,
    buildPlan,
    pushPlan,
    listCommits,
    diffTrees,
    restoreToTree,
    planRevert,
    commitEntries,
    fetchResolvedFile,
    downloadZip,
    MAX_DOWNLOAD_BYTES
};
