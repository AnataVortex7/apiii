"""Extra bot tokens: each bot reads/streams the files IT uploaded, so the user account is used less.
Tokens stay on the server; the web page only ever gets the bot's name and username."""
import asyncio, json, os
from flask import Response, jsonify, request

S = None                  # the storage_app module
_clients = {}             # bot id -> started pyrogram Client
_errors = {}              # bot id -> last start error
_owner = {}               # (gid, msg_id) -> bot id that could open it
_lock = None              # one add/replace/remove at a time (on the Telegram loop)


def _load():
    if S.MONGO_URI:
        try:
            doc = S._get_mongo_db()["session"].find_one({"_id": "extra_bots"})
            if doc:
                return doc["bots"]
        except Exception as e:
            print(f"[bots] mongo load failed: {e}", flush=True)
    row = S.db_one("SELECT value FROM meta WHERE key='extra_bots'")
    return json.loads(row["value"]) if row else []


def _save(bots):
    S.meta_set("extra_bots", json.dumps(bots))
    if S.MONGO_URI:
        S._get_mongo_db()["session"].replace_one({"_id": "extra_bots"}, {"_id": "extra_bots", "bots": bots}, upsert=True)


async def _start(token, sess=None):
    c = S.Client(name=f"xbot_{token.split(':')[0]}", api_id=S.API_ID, api_hash=S.API_HASH, bot_token=token,
                 session_string=sess or None, in_memory=True, no_updates=True, sleep_threshold=12,
                 max_concurrent_transmissions=S.TG_TRANSMISSIONS)
    await c.start()
    return c


async def _stop(bot_id):
    c = _clients.pop(bot_id, None)
    for k in [k for k, v in _owner.items() if v == bot_id]:
        _owner.pop(k, None)
    if c:
        try:
            await c.stop()
        except Exception:
            pass


async def start_all():
    for b in _load():
        try:
            try:
                c = await _start(b["token"], b.get("session"))
            except Exception:                      # saved session revoked: log in with the token again
                c = await _start(b["token"])
            _clients[b["id"]] = c
            _errors.pop(b["id"], None)
        except Exception as e:
            _errors[b["id"]] = type(e).__name__
            print(f"[bots] @{b.get('username')} failed: {type(e).__name__}", flush=True)


async def resolve(gid, msg_id):
    """-> (client, message) from whichever extra bot can open the file, else (None, None)."""
    first = _owner.get((gid, msg_id))
    for bot_id, c in sorted(list(_clients.items()), key=lambda x: x[0] != first):
        try:
            m = await c.get_messages(gid, msg_id)
            if S._ok_msg(m):
                _owner[(gid, msg_id)] = bot_id
                return c, m
        except Exception as e:
            print(f"[bots] {bot_id} cannot read {gid}/{msg_id}: {type(e).__name__}", flush=True)
    return None, None


async def _set(token, replace_id):
    global _lock
    _lock = _lock or asyncio.Lock()
    async with _lock:
        tid = int(token.split(":")[0])
        if str(tid) == S.BOT_TOKEN.split(":")[0]:
            raise ValueError("This is already the main bot (BOT_TOKEN).")
        c = await _start(token)                    # new token must work before anything is changed
        me = await c.get_me()
        entry = {"id": me.id, "name": me.first_name or me.username or str(me.id),
                 "username": me.username or "", "token": token, "session": await c.export_session_string()}
        for old in {me.id, replace_id} - {0}:
            await _stop(old)
            _errors.pop(old, None)
        _save([b for b in _load() if b["id"] not in (me.id, replace_id)] + [entry])
        _clients[me.id] = c
        return entry["name"]


async def _remove(bot_id):
    await _stop(bot_id)
    _save([b for b in _load() if b["id"] != bot_id])


async def _admin_bots(gid):
    from pyrogram.enums import ChatMembersFilter
    await S._warm()
    out = []
    async for m in S._rd().get_chat_members(gid, filter=ChatMembersFilter.ADMINISTRATORS):
        u = m.user
        if u and u.is_bot:
            out.append({"id": u.id, "name": u.first_name or "", "username": u.username or ""})
    return out


def init(app, storage):
    global S
    S = storage

    @app.route("/api/bots")
    @S.require_api
    def bots_list():
        bots = [{"id": b["id"], "name": b["name"], "username": b["username"],
                 "ready": b["id"] in _clients, "error": _errors.get(b["id"], "")} for b in _load()]
        have = {b["id"] for b in bots} | {int(S.BOT_TOKEN.split(":")[0] or 0)}
        missing, gid = [], S.req_group()
        if gid:
            try:
                missing = [a for a in S.tg(_admin_bots(gid), timeout=30, cancel=True) if a["id"] not in have]
            except Exception as e:
                print(f"[bots] admin list failed: {type(e).__name__}", flush=True)
        return jsonify({"ok": True, "bots": bots, "missing": missing})

    @app.route("/api/bots", methods=["POST"])
    @S.require_api
    def bots_change():
        d = request.get_json(silent=True) or {}
        try:
            if d.get("remove"):
                S.tg(_remove(int(d["remove"])), timeout=30)
                return jsonify({"ok": True, "msg": "Bot removed"})
            token = str(d.get("token", "")).strip()
            head, _, tail = token.partition(":")
            if not head.isdigit() or len(tail) < 30:
                return jsonify({"ok": False, "msg": "That is not a valid bot token"})
            name = S.tg(_set(token, int(d.get("replace") or 0)), timeout=60, cancel=True)
            return jsonify({"ok": True, "msg": f"{name} is ready"})
        except ValueError as e:
            return jsonify({"ok": False, "msg": str(e)})
        except Exception as e:                     # never echo the exception text: it could hold the token
            return jsonify({"ok": False, "msg": f"Could not start bot ({type(e).__name__})"})

    @app.route("/bots.js")
    def bots_js():
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "bots_ui.js"), encoding="utf-8") as f:
            return Response(f.read(), mimetype="application/javascript", headers={"Cache-Control": "no-cache"})
