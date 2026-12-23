(() => {
  const el = (tag, text, attrs) => Object.assign(document.createElement(tag), { textContent: text || '' }, attrs);
  const d = el('dialog'), list = el('div'), title = el('b'), msg = el('p');
  const input = el('input', '', { type: 'password', placeholder: 'Bot token (from @BotFather)', autocomplete: 'off' });
  const save = el('button'), cancel = el('button', 'Cancel replace');
  let replace = 0;
  d.style.cssText = 'width:min(420px,92vw);border:1px solid #8886;border-radius:12px;padding:16px;background:Canvas;color:CanvasText;color-scheme:light dark';
  input.style.cssText = 'width:100%;box-sizing:border-box;padding:9px;margin:8px 0';

  async function call(body) {
    const g = localStorage.getItem('bots_g') || '';
    const opt = { headers: { 'X-Requested-With': 'fetch', 'Content-Type': 'application/json' } };
    if (body) Object.assign(opt, { method: 'POST', body: JSON.stringify(body) });
    try { return await (await fetch('/api/bots' + (g && !body ? '?g=' + encodeURIComponent(g) : ''), opt)).json(); }
    catch (e) { return { ok: false, msg: 'Network error' }; }
  }
  function mode(bot) {
    replace = bot ? bot.id : 0;
    title.textContent = bot ? 'Replace token of ' + bot.name : 'Add a bot';
    save.textContent = bot ? 'Replace token' : 'Add bot';
    cancel.hidden = !bot; input.value = '';
  }
  function row(text, ...buttons) {
    const r = el('div'); r.style.cssText = 'display:flex;gap:6px;align-items:center;margin:6px 0';
    const s = el('span', text); s.style.flex = '1';
    r.append(s, ...buttons); return r;
  }
  async function load() {
    list.textContent = 'Loading…';
    const r = await call();
    list.textContent = r.ok ? '' : r.msg;
    if (!r.ok) return;
    if (!r.bots.length) list.append(el('p', 'No extra bots yet.'));
    r.bots.forEach(b => list.append(row(
      (b.ready ? '🟢 ' : '🔴 ') + b.name + (b.username ? ' (@' + b.username + ')' : '') + (b.error ? ' ' + b.error : ''),
      el('button', 'Replace', { onclick: () => { mode(b); input.focus(); } }),
      el('button', 'Remove', { onclick: async () => { const x = await call({ remove: b.id }); msg.textContent = x.msg; mode(); load(); } }))));
    if (r.missing.length) {
      list.append(el('p', 'Admin bots in this group without a token:'));
      r.missing.forEach(a => list.append(row(a.name + (a.username ? ' (@' + a.username + ')' : ''))));
    }
  }
  save.onclick = async () => {
    save.disabled = true; msg.textContent = 'Checking token…';
    const r = await call({ token: input.value, replace });
    save.disabled = false; msg.textContent = r.msg;
    if (r.ok) { mode(); load(); }
  };
  cancel.onclick = () => mode();
  d.append(el('h3', 'Bots for viewing files'), list, title, input, save, cancel, msg,
    el('button', 'Close', { onclick: () => d.close() }));
  document.body.append(d);

  const open = el('button', '🤖 Add bots', { title: 'Add multiple bots for file view' });
  open.style.cssText = 'position:fixed;right:14px;bottom:calc(76px + env(safe-area-inset-bottom,0px));z-index:50;padding:10px 14px;border-radius:20px;border:0;background:#2481cc;color:#fff';
  open.onclick = () => { msg.textContent = ''; mode(); d.showModal(); load(); };
  document.body.append(open);
})();
