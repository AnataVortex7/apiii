"""Start-up check of the MongoDB address used by tgstorage.

Prints which variable is used, its value, what is wrong with it and whether the database answers. The password is
printed masked (first and last 2 characters); MONGO_SHOW_PASSWORD=1 prints it in full. Common paste mistakes (quotes, spaces, "NAME=" in front, unescaped characters in the password)
are repaired for this process."""
import os, re, threading
from urllib.parse import quote_plus, unquote


def say(msg):
    print(f"[mongo-check] {msg}", flush=True)


def _parse_error(uri):
    from pymongo.uri_parser import parse_uri
    try:
        parse_uri(uri)
        return ""
    except Exception as e:
        return f"{type(e).__name__}: {str(e)[:200]}"


def _split(uri):
    """-> (scheme, user, password or None, rest after the last '@')"""
    scheme, _, body = uri.partition("://")
    if "@" not in body:
        return scheme, "", None, body
    cred, _, rest = body.rpartition("@")
    user, sep, pwd = cred.partition(":")
    return scheme, user, (pwd if sep else None), rest


def describe(uri):
    scheme, user, pwd, rest = _split(uri)
    if pwd is None and not user:
        return f"length={len(uri)}, starts with mongodb={uri.startswith('mongodb')}, no '@' found"
    bad = sorted({c for c in (user + (pwd or "")) if c in "/:?#[]@ "})
    host = re.split(r"[/?]", rest)[0]
    return (f"length={len(uri)}, scheme={scheme if scheme.startswith('mongodb') else 'WRONG'}, host={host}, "
            f"unescaped characters in user/password: {' '.join(repr(c) for c in bad) if bad else 'none'}")


def mask(uri):
    """The value as typed, with the password hidden (unless MONGO_SHOW_PASSWORD=1)."""
    if os.environ.get("MONGO_SHOW_PASSWORD", "").strip() == "1":
        return repr(uri)
    head, sep, body = uri.partition("://")
    if not sep or "@" not in body:
        return repr(uri) if ":" not in uri or uri.strip().startswith("mongodb") else f"<{len(uri)} characters, hidden because no '@' was found>"
    cred, _, rest = body.rpartition("@")
    user, colon, pwd = cred.partition(":")
    if colon:
        pwd = (pwd[:2] + "*" * 6 + pwd[-2:] if len(pwd) >= 8 else "*" * 6) + f" <{len(pwd)} chars>"
    return repr(f"{head}://{user}{colon}{pwd}@{rest}")


def show_all(chosen):
    """Every MongoDB variable in the environment, and which one tgstorage took."""
    for name, value in (("TG_MONGO_URI", os.environ.get("TG_MONGO_URI", "")),
                        ("MONGO_URI", os.environ.get("APIII_MONGO_URI", "")),
                        ("MONGODB_URI", os.environ.get("APIII_MONGODB_URI", ""))):
        mark = "  <-- tgstorage uses this one" if name == chosen else ""
        say(f"  {name} = {mask(value) if value else '(not set)'}{mark}")


def repair(raw):
    """-> (uri, list of what was changed)"""
    uri, done = raw.strip(), []
    if uri != raw:
        done.append("removed spaces / new line around it")
    m = re.match(r"^(?:export\s+)?[A-Z_]*MONGO[A-Z_]*\s*=\s*", uri)
    if m:
        uri = uri[m.end():]
        done.append("removed 'NAME=' in front")
    if len(uri) > 1 and uri[0] in "\"'" and uri[-1] == uri[0]:
        uri = uri[1:-1].strip()
        done.append("removed quotes")
    # Node reads '+' in a password as '+', Python reads it as a space -> "bad auth" only on the Python side
    scheme, user, pwd, rest = _split(uri)
    if uri.startswith("mongodb") and pwd is not None and "+" in user + pwd:
        uri = f"{scheme}://{user.replace('+', '%2B')}:{pwd.replace('+', '%2B')}@{rest}"
        done.append("kept '+' in user / password as '+'")
    if uri.startswith("mongodb") and _parse_error(uri):
        scheme, user, pwd, rest = _split(uri)
        if pwd is not None:
            fixed = f"{scheme}://{quote_plus(unquote(user))}:{quote_plus(unquote(pwd))}@{rest}"
            if fixed != uri and not _parse_error(fixed):
                uri = fixed
                done.append("escaped special characters in user / password")
    return uri, done


def _ping(uri, source, raw):
    try:
        from pymongo import MongoClient
        c = MongoClient(uri, serverSelectionTimeoutMS=8000)
        try:
            c.admin.command("ping")
            say("database answered: OK")
        finally:
            c.close()
    except Exception as e:
        say(f"ERROR from database: {type(e).__name__}: {str(e)[:250]}")
        say(f"ERROR is with variable {source} = {mask(raw)}")
        if "auth" in str(e).lower():
            say("bad auth = the database user name or password in that value is wrong for that cluster")
        show_all(source)


def run():
    source = os.environ.get("TG_MONGO_SOURCE") or "MONGO_URI"
    raw = os.environ.get("MONGO_URI", "") or os.environ.get("MONGODB_URI", "")
    if not raw.strip():
        say("no MongoDB address set (TG_MONGO_URI / MONGO_URI)")
        return
    say(f"tgstorage uses: {source}")
    show_all(source)
    say(f"as given: {describe(raw)}")
    err = _parse_error(raw)
    if err:
        say(f"PROBLEM: {err}")
    uri, done = repair(raw)
    if done:
        say("repaired: " + ", ".join(done))
    os.environ["MONGO_URI"] = os.environ["MONGODB_URI"] = uri
    left = _parse_error(uri)
    if left:
        say(f"STILL WRONG, fix {source} = {mask(raw)} : {left}")
        return
    if "<" in (_split(uri)[2] or ""):
        say("the password still looks like the Atlas placeholder <password>")
    threading.Thread(target=_ping, args=(uri, source, raw), daemon=True, name="mongo-check").start()
