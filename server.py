"""MIMIC patient explorer: a local, read-only web app over the 100 HDS coded MIMIC-IV demo FHIR bundles.

usage:  python server.py [--port 8766] [--rebuild] [--zip HDS_mimic_iv_demo_coded_fhir_*.zip]
Then open http://127.0.0.1:8766

The first start builds index/mimic.sqlite (about 2-3 min). After that every request is a SQLite lookup.
Only the Python standard library is used at run time; the page has no external dependencies.
Every relationship shown is a FHIR reference in a bundle (or the stay a derived fact names).
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
import threading
import traceback
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import build_index as bi

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
DB_PATH = bi.DEFAULT_OUT
MAX_LIMIT = 1000
CODE_FIELDS = ("code", "medicationCodeableConcept", "type", "class", "category", "bodySite", "valueCodeableConcept",
               "interpretation", "route", "method", "maritalStatus")

_local = threading.local()


def db() -> sqlite3.Connection:
    c = getattr(_local, "db", None)
    if c is None:
        c = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, check_same_thread=False)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA cache_size=-200000")
        c.execute("PRAGMA mmap_size=2000000000")
        _local.db = c
    return c


def brief(row) -> dict:
    b = json.loads(row["brief"]) if row["brief"] else {}
    b.update(rid=row["rid"], rtype=row["rtype"], name=row["name"] or row["rid"], date=row["date"])
    return b


def stub(dtype: str, dst: str) -> dict:
    return {"rid": dst, "rtype": dtype or "?", "name": f"{dtype or 'Resource'} {dst[:8]}…", "missing": True}


# ------------------------------------------------------------------------------------------------------------ queries
class Data:
    def __init__(self) -> None:
        c = db()
        bi.NAMES.load_db(c)
        self.meta = {k: v for k, v in c.execute("SELECT k, v FROM meta")}
        self.patients = []
        enc = {}
        for pid, sub, n in c.execute("SELECT pid, sub, COUNT(*) FROM res WHERE rtype='Encounter' GROUP BY 1, 2"):
            enc.setdefault(pid, {})[sub] = n
        for r in c.execute("SELECT * FROM patients ORDER BY pid"):
            p = dict(r)
            p["counts"] = json.loads(p["counts"])
            p["encounters"] = enc.get(p["pid"], {})
            try:
                p["age_first"] = int(p["first"][:4]) - int(p["birth"][:4])
            except (TypeError, ValueError):
                p["age_first"] = None
            self.patients.append(p)
        self.by_pid = {p["pid"]: p for p in self.patients}
        self.by_rid = {p["rid"]: p["pid"] for p in self.patients}
        self.type_counts = {t: n for t, n in c.execute("SELECT rtype, COUNT(*) FROM res GROUP BY 1")}
        self.n_refs = c.execute("SELECT COUNT(*) FROM refs").fetchone()[0]

    # -- one resource ------------------------------------------------------------------------------------------------
    def row(self, pid: str, rid: str):
        return db().execute("SELECT * FROM res WHERE pid=? AND rid=?", (pid, rid)).fetchone()

    def groups(self, pid: str, rid: str, rtype: str) -> list[dict]:
        c = db()
        out = []
        for path, dtype, n in c.execute("SELECT path, dtype, COUNT(*) FROM refs WHERE pid=? AND src=? GROUP BY 1, 2",
                                        (pid, rid)):
            out.append({"key": f"out|{path}|{dtype}|", "dir": "out", "path": path, "rtype": dtype, "sub": "", "n": n})
        for path, rt, sub, n in c.execute(
                """SELECT f.path, r.rtype, r.sub, COUNT(*) FROM refs f JOIN res r ON r.pid=f.pid AND r.rid=f.src
                   WHERE f.pid=? AND f.dst=? GROUP BY 1, 2, 3""", (pid, rid)):
            out.append({"key": f"in|{path}|{rt}|{sub}", "dir": "in", "path": path, "rtype": rt, "sub": sub, "n": n})
        if rtype == "Patient":  # the medication catalogue entries point at nobody; they belong to the patient's bundle
            n = c.execute("SELECT COUNT(*) FROM res WHERE pid=? AND rtype='Medication'", (pid,)).fetchone()[0]
            if n:
                out.append({"key": "bundle||Medication|", "dir": "bundle", "path": "in bundle", "rtype": "Medication",
                            "sub": "", "n": n})
        for g in out:
            g["concepts"] = None
        return out

    def _group_sql(self, pid: str, rid: str, key: str) -> tuple[str, list]:
        d, path, rtype, sub = key.split("|", 3)
        if d == "out":
            return ("""SELECT r.*, f.dst AS _dst, f.dtype AS _dtype FROM refs f LEFT JOIN res r ON r.pid=f.pid AND r.rid=f.dst
                       WHERE f.pid=? AND f.src=? AND f.path=? AND f.dtype=?""", [pid, rid, path, rtype])
        if d == "bundle":
            return "SELECT r.* FROM res r WHERE r.pid=? AND r.rtype=?", [pid, rtype]
        return ("""SELECT r.* FROM refs f JOIN res r ON r.pid=f.pid AND r.rid=f.src
                   WHERE f.pid=? AND f.dst=? AND f.path=? AND r.rtype=? AND r.sub=?""", [pid, rid, path, rtype, sub])

    def concepts(self, pid: str, rid: str, key: str, q: str) -> list[dict]:
        sql, args = self._group_sql(pid, rid, key)
        if q:
            sql += " AND (r.name LIKE ? OR r.ckey LIKE ?)"
            args += [f"%{q}%", f"%{q}%"]
        c = db()
        # bare columns with a single MAX() come from the row holding the maximum: the latest value of each concept
        last = c.execute(f"SELECT ckey, name, COUNT(*) AS n, MAX(date) AS last, brief FROM ({sql}) GROUP BY ckey "
                         "ORDER BY n DESC, name", args).fetchall()
        first = {k: f for k, f in c.execute(f"SELECT ckey, MIN(date) FROM ({sql}) GROUP BY ckey", args)}
        out = []
        for r in last:
            b = json.loads(r["brief"]) if r["brief"] else {}
            out.append({"ckey": r["ckey"], "name": r["name"], "n": r["n"], "first": first.get(r["ckey"]),
                        "last": r["last"], "last_value": b.get("value"), "last_flag": b.get("flag"),
                        "code": b.get("code"), "orig": b.get("orig")})
        return out

    def items(self, pid: str, rid: str, key: str, ckey: str | None, q: str, offset: int, limit: int,
              order: str = "desc") -> dict:
        sql, args = self._group_sql(pid, rid, key)
        if ckey:
            sql += " AND r.ckey=?"
            args.append(ckey)
        if q:
            sql += " AND (r.name LIKE ? OR r.brief LIKE ?)"
            args += [f"%{q}%", f"%{q}%"]
        c = db()
        total = c.execute(f"SELECT COUNT(*) FROM ({sql})", args).fetchone()[0]
        rows = c.execute(f"{sql} ORDER BY r.date {'ASC' if order == 'asc' else 'DESC'}, r.name LIMIT ? OFFSET ?",
                         args + [limit, offset]).fetchall()
        items = []
        for r in rows:
            if r["rid"] is None:  # a reference to something the bundle does not hold
                items.append(stub(r["_dtype"], r["_dst"]))
            else:
                items.append(brief(r))
        return {"total": total, "offset": offset, "items": items}

    def resource(self, pid: str, rid: str) -> dict | None:
        r = self.row(pid, rid)
        if r is None:
            return None
        raw = json.loads(zlib.decompress(r["raw"]))
        out_refs = []
        for path, dtype, dst in db().execute("SELECT path, dtype, dst FROM refs WHERE pid=? AND src=?", (pid, rid)):
            t = self.row(pid, dst)
            out_refs.append({"path": path, "node": brief(t) if t else stub(dtype, dst)})
        codes = []
        for f in CODE_FIELDS:
            v = raw.get(f)
            for i, cc in enumerate(v if isinstance(v, list) else [v] if isinstance(v, dict) else []):
                if isinstance(cc, dict) and ("coding" in cc or "text" in cc):
                    codes.append({"field": f + (f"[{i}]" if isinstance(v, list) else ""), **bi.decode_cc(cc)})
                elif f == "class" and isinstance(cc, dict) and "code" in cc:
                    codes.append({"field": f, **bi.decode_cc({"coding": [cc]})})
        for f in ("dosage", ):
            for k2 in ("route", "method"):
                cc = (raw.get(f) or {}).get(k2)
                if cc:
                    codes.append({"field": f"{f}.{k2}", **bi.decode_cc(cc)})
        for e in bi.ext(raw, bi.FINDING):
            codes.append({"field": "derived finding (HDS)", **bi.decode_cc(e.get("valueCodeableConcept"))})
        if raw.get("medicationReference"):
            m = self.row(pid, bi.ref_id(raw["medicationReference"]["reference"])[1])
            if m:
                mr = json.loads(zlib.decompress(m["raw"]))
                codes.append({"field": "medication (via Medication.code)", **bi.decode_cc(mr.get("code"))})
        return {"node": brief(r), "pid": pid, "raw": raw, "codes": codes, "out": out_refs,
                "groups": self.groups(pid, rid, r["rtype"])}

    def node(self, pid: str, rid: str) -> dict | None:
        r = self.row(pid, rid)
        if r is None:
            return None
        return {"node": brief(r), "pid": pid, "patient": self.by_pid.get(pid),
                "groups": self.groups(pid, rid, r["rtype"])}

    # -- patient level ------------------------------------------------------------------------------------------------
    def timeline(self, pid: str) -> dict:
        c = db()
        encs = [brief(r) for r in c.execute("SELECT * FROM res WHERE pid=? AND rtype='Encounter' ORDER BY date", (pid,))]
        parent = {s: d for s, d in c.execute("""SELECT src, dst FROM refs WHERE pid=? AND path='partOf' AND dtype='Encounter'""",
                                             (pid,))}
        counts: dict[str, dict] = {}
        for enc, rt, n in c.execute("SELECT enc, rtype, COUNT(*) FROM res WHERE pid=? AND enc IS NOT NULL GROUP BY 1, 2",
                                    (pid,)):
            counts.setdefault(enc, {})[rt] = n
        dx: dict[str, list] = {}
        for enc, name in c.execute("SELECT enc, name FROM res WHERE pid=? AND rtype='Condition'", (pid,)):
            dx.setdefault(enc, []).append(name)
        for e in encs:
            e["parent"] = parent.get(e["rid"])
            e["counts"] = counts.get(e["rid"], {})
            e["conditions"] = dx.get(e["rid"], [])
        return {"patient": self.by_pid.get(pid), "encounters": encs}

    def find(self, pid: str, q: str, limit: int) -> list[dict]:
        rows = db().execute("""SELECT rtype, sub, ckey, name, COUNT(*) n, MAX(date) last FROM res
                               WHERE pid=? AND (name LIKE ? OR ckey LIKE ?) AND rtype NOT IN ('Patient')
                               GROUP BY ckey ORDER BY n DESC LIMIT ?""", (pid, f"%{q}%", f"%{q}%", limit)).fetchall()
        return [dict(r) for r in rows]

    def by_concept(self, pid: str, ckey: str, offset: int, limit: int) -> dict:
        c = db()
        total = c.execute("SELECT COUNT(*) FROM res WHERE ckey=? AND pid=?", (ckey, pid)).fetchone()[0]
        rows = c.execute("SELECT * FROM res WHERE ckey=? AND pid=? ORDER BY date ASC LIMIT ? OFFSET ?",
                         (ckey, pid, limit, offset)).fetchall()
        return {"total": total, "offset": offset, "items": [brief(r) for r in rows]}

    # -- cohort -------------------------------------------------------------------------------------------------------
    def search(self, q: str, rtype: str | None, limit: int) -> dict:
        ql = q.strip().lower()
        pats = [p for p in self.patients if ql in p["pid"].lower() or ql in (p["mrn"] or "").lower()][:10]
        sql = "SELECT * FROM concepts WHERE (lower(name) LIKE ? OR lower(code) LIKE ? OR lower(ckey) LIKE ?)"
        args: list = [f"%{ql}%"] * 3
        if rtype:
            sql += " AND rtype=?"
            args.append(rtype)
        sql += " ORDER BY (lower(name)=?) DESC, (lower(name) LIKE ?) DESC, n_pat DESC, n_res DESC LIMIT ?"
        args += [ql, f"{ql}%", limit]
        return {"patients": pats, "concepts": [dict(r) for r in db().execute(sql, args)]}

    def concept(self, ckey: str) -> dict | None:
        c = db()
        r = c.execute("SELECT * FROM concepts WHERE ckey=?", (ckey,)).fetchone()
        if r is None:
            return None
        pats = []
        for pid, n, first, last in c.execute("SELECT pid, COUNT(*), MIN(date), MAX(date) FROM res WHERE ckey=? GROUP BY pid "
                                             "ORDER BY 2 DESC", (ckey,)):
            p = self.by_pid.get(pid, {})
            pats.append({"pid": pid, "rid": p.get("rid"), "gender": p.get("gender"), "age_first": p.get("age_first"),
                         "n": n, "first": first, "last": last})
        return {"concept": dict(r), "patients": pats}

    def meta_json(self) -> dict:
        return {**self.meta, "patients": len(self.patients), "resources": sum(self.type_counts.values()),
                "types": self.type_counts, "refs": self.n_refs}


D: Data | None = None


def _int(v, default=None):
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


class Handler(BaseHTTPRequestHandler):
    server_version = "MimicExplorer/1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, code: int = 200) -> None:
        self._send(code, json.dumps(obj, default=str, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self) -> None:  # noqa: N802
        try:
            u = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            p = u.path
            if not p.startswith("/api/"):
                return self._static(p)
            d = D
            assert d is not None
            lim = max(1, min(MAX_LIMIT, _int(q.get("limit"), 50)))
            off = max(0, _int(q.get("offset"), 0))
            pid, rid = q.get("pid", ""), q.get("rid", "")
            if p == "/api/meta":
                return self._json(d.meta_json())
            if p == "/api/patients":
                return self._json(d.patients)
            if p == "/api/search":
                return self._json(d.search(q.get("q", ""), q.get("type") or None, lim))
            if p == "/api/concept":
                r = d.concept(q.get("key", ""))
                return self._json(r) if r else self._json({"error": "no such concept"}, 404)
            if pid and pid not in d.by_pid:
                return self._json({"error": f"no patient {pid}"}, 404)
            if p == "/api/node":
                r = d.node(pid, rid or d.by_pid[pid]["rid"])
                return self._json(r) if r else self._json({"error": f"no resource {rid} in {pid}"}, 404)
            if p == "/api/resource":
                r = d.resource(pid, rid)
                return self._json(r) if r else self._json({"error": f"no resource {rid} in {pid}"}, 404)
            if p == "/api/concepts":
                return self._json(d.concepts(pid, rid, q.get("g", ""), (q.get("q") or "").strip()))
            if p == "/api/items":
                return self._json(d.items(pid, rid, q.get("g", ""), q.get("ckey") or None, (q.get("q") or "").strip(),
                                          off, lim, q.get("order", "desc")))
            if p == "/api/timeline":
                return self._json(d.timeline(pid))
            if p == "/api/find":
                return self._json(d.find(pid, (q.get("q") or "").strip(), lim))
            if p == "/api/byconcept":
                return self._json(d.by_concept(pid, q.get("ckey", ""), off, lim))
            return self._json({"error": "not found"}, 404)
        except Exception as e:  # never take the server down
            traceback.print_exc()
            return self._json({"error": f"{type(e).__name__}: {e}"}, 500)

    def _static(self, p: str) -> None:
        name = "index.html" if p in ("/", "") else p.lstrip("/")
        f = (STATIC / name).resolve()
        if STATIC not in f.parents or not f.is_file():
            return self._send(404, b"not found", "text/plain")
        ctype = {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}.get(f.suffix, "application/octet-stream")
        self._send(200, f.read_bytes(), ctype + "; charset=utf-8")


def main() -> None:
    global D
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8766)
    ap.add_argument("--zip", default=str(bi.DEFAULT_ZIP) if bi.DEFAULT_ZIP else None)
    ap.add_argument("--rebuild", action="store_true")
    a = ap.parse_args()
    if a.rebuild or not DB_PATH.exists():
        if not a.zip or not Path(a.zip).exists():
            sys.exit("HDS coded bundle zip not found (pass --zip)")
        print("building the index (2-3 min) …", flush=True)
        bi.build(Path(a.zip), DB_PATH)
    D = Data()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    srv.daemon_threads = True
    print(f"MIMIC patient explorer ready: http://127.0.0.1:{a.port}   ({len(D.patients)} patients, "
          f"{sum(D.type_counts.values()):,} resources, {D.n_refs:,} references)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
