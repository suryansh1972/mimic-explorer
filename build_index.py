"""Build the MIMIC explorer index: one SQLite file holding every resource, every reference and every derived fact
of the 100 HDS coded MIMIC-IV demo bundles.

usage:  python build_index.py [--zip HDS_mimic_iv_demo_coded_fhir_*.zip] [--out index/mimic.sqlite]

Nothing is invented: each row is a resource of a bundle (kept whole, zlib-compressed) or a fact of a derived file.
Names are only looked up for display: SNOMED CT (local RF2 release, US preferred term), OptimusKG node names (HP, MONDO,
CHEMBL, ...), else the record's own text or the display of the codes the HDS build replaced.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import json
import re
import sqlite3
import sys
import time
import zipfile
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
HDX = HERE.parent
DEFAULT_ZIP = next(iter(sorted(HDX.glob("HDS_mimic_iv_demo_coded_fhir_*.zip"), reverse=True)), None)
DEFAULT_OUT = HERE / "index" / "mimic.sqlite"
SNOMED_DIR = next(iter(sorted(HDX.glob("SnomedCT_InternationalRF2_PRODUCTION_*"), reverse=True)), None)
OKG_NODES = HDX / "optimuskg-explorer" / "index" / "nodes.parquet"

ADDED = "urn:hds:fhir:coding-added"
REPLACED = "urn:hds:fhir:replaced-codings"
FINDING = "urn:hds:fhir:derived-finding"

SYS_SHORT = {
    "http://snomed.info/sct": "SNOMED", "http://loinc.org": "LOINC", "http://hl7.org/fhir/sid/icd-10-cm": "ICD-10-CM",
    "http://hl7.org/fhir/sid/icd-9-cm": "ICD-9-CM", "http://www.cms.gov/Medicare/Coding/ICD10": "ICD-10-PCS",
    "http://hl7.org/fhir/sid/ndc": "NDC", "http://www.nlm.nih.gov/research/umls/rxnorm": "RxNorm",
    "http://purl.obolibrary.org/obo/hp.owl": "HPO", "http://purl.obolibrary.org/obo/mondo.owl": "MONDO",
    "https://www.ebi.ac.uk/chembl": "ChEMBL", "http://www.drugbank.ca": "DrugBank", "http://www.ebi.ac.uk/efo/efo.owl": "EFO",
    "http://www.whocc.no/atc": "ATC", "http://purl.obolibrary.org/obo/doid.owl": "DOID", "http://www.orpha.net": "Orphanet",
    "http://www.nlm.nih.gov/research/umls": "UMLS",
}

SUBTYPE = {  # meta.profile suffix -> readable sub-kind
    "mimic-observation-chartevents": "ICU chart events", "mimic-observation-labevents": "Lab results",
    "mimic-observation-datetimeevents": "ICU date/time events", "mimic-observation-outputevents": "ICU output events",
    "mimic-observation-vital-signs": "ED vital signs", "mimic-observation-ed": "ED observations",
    "mimic-observation-micro-test": "Microbiology tests", "mimic-observation-micro-org": "Microbiology organisms",
    "mimic-observation-micro-susc": "Antibiotic susceptibility",
    "mimic-medication-administration": "Hospital (eMAR)", "mimic-medication-administration-icu": "ICU inputs",
    "mimic-medication-dispense": "Hospital pharmacy", "mimic-medication-dispense-ed": "ED pyxis",
    "mimic-medication-statement-ed": "ED medication reconciliation",
    "mimic-procedure": "Hospital (ICD)", "mimic-procedure-ed": "ED", "mimic-procedure-icu": "ICU procedure events",
}
ENC_SUB = {"encounter-hosp": "Hospital admission", "encounter-ed": "ED visit", "encounter-icu": "ICU stay"}


def short_sys(s: str | None) -> str:
    if not s:
        return ""
    if s in SYS_SHORT:
        return SYS_SHORT[s]
    m = re.search(r"CodeSystem/(?:mimic-)?(.+)$", s)
    return ("MIMIC " + m.group(1)) if m and "mimic" in s else s.rsplit("/", 1)[-1]


# ---------------------------------------------------------------------------------------------------------- names
class Names:
    def __init__(self) -> None:
        self.sct: dict[str, str] = {}
        self.sct_tag: dict[str, str] = {}
        self.okg: dict[str, str] = {}
        self.used: dict[tuple[str, str], str] = {}   # every name looked up, stored in the index for the server

    def load(self) -> None:
        t = time.time()
        if SNOMED_DIR:
            term = SNOMED_DIR / "Snapshot" / "Terminology"
            desc = next(term.glob("sct2_Description_Snapshot-en_*.txt"))
            lang = next((SNOMED_DIR / "Snapshot" / "Refset" / "Language").glob("der2_cRefset_LanguageSnapshot-en_*.txt"))
            preferred = set()
            with open(lang, encoding="utf-8") as f:
                r = csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
                next(r)
                for row in r:  # id effectiveTime active moduleId refsetId referencedComponentId acceptabilityId
                    if row[2] == "1" and row[4] == "900000000000509007" and row[6] == "900000000000548007":
                        preferred.add(row[5])
            with open(desc, encoding="utf-8") as f:
                r = csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
                next(r)
                for row in r:  # id effectiveTime active moduleId conceptId languageCode typeId term
                    if row[2] != "1":
                        continue
                    if row[6] == "900000000000003001":  # FSN -> semantic tag
                        m = re.search(r"\(([^()]+)\)$", row[7])
                        if m:
                            self.sct_tag[row[4]] = m.group(1)
                        self.sct.setdefault(row[4], re.sub(r"\s*\([^()]+\)$", "", row[7]))
                    elif row[0] in preferred:
                        self.sct[row[4]] = row[7]
            print(f"  SNOMED CT names: {len(self.sct):,}", flush=True)
        else:
            print("  SNOMED CT release not found: SNOMED codes shown without names", flush=True)
        if OKG_NODES.exists():
            try:
                import polars as pl
                n = pl.read_parquet(OKG_NODES, columns=["id", "name"]).drop_nulls()
                self.okg = dict(zip(n["id"].to_list(), n["name"].to_list()))
                print(f"  OptimusKG names: {len(self.okg):,}", flush=True)
            except Exception as e:  # polars missing: names from the record only
                print(f"  OptimusKG names skipped ({e})", flush=True)
        print(f"  names loaded in {time.time() - t:.1f}s", flush=True)

    def of(self, system: str | None, code: str | None) -> str | None:
        if not code:
            return None
        key = (system or "", code)
        if key in self.used:
            return self.used[key]
        if system == "http://snomed.info/sct":
            n = self.sct.get(code)
        else:
            n = self.okg.get(code.replace(":", "_")) or self.okg.get(code)
        if n:
            self.used[key] = n
        return n

    def load_db(self, db) -> None:
        """Server side: the names the build looked up (no SNOMED release needed at run time)."""
        self.used = {(s, c): n for s, c, n in db.execute("SELECT system, code, name FROM names")}
        self.sct, self.okg = {}, {}

    def of_stage1(self, sid: str) -> str | None:
        if sid.startswith("SCTID:"):
            return self.sct.get(sid[6:])
        return self.okg.get(sid)


NAMES = Names()


# ---------------------------------------------------------------------------------------------------------- codes
def ext(o: dict, url: str) -> list[dict]:
    return [x for x in (o.get("extension") or []) if x.get("url") == url]


def added_info(c: dict) -> dict | None:
    e = ext(c, ADDED)
    if not e:
        return None
    out = {}
    for x in e[0].get("extension") or []:
        out[x["url"]] = x.get("valueString")
    return out


def decode_cc(cc: dict | None) -> dict:
    """A CodeableConcept as {final: [...], replaced: [...], text}: final = codings as they stand, replaced = the codes
    the HDS build moved into urn:hds:fhir:replaced-codings."""
    if not cc:
        return {"final": [], "replaced": [], "text": None}
    final = []
    for c in cc.get("coding") or []:
        a = added_info(c)
        final.append({"system": c.get("system"), "sys": short_sys(c.get("system")), "code": c.get("code"),
                      "display": c.get("display"), "name": NAMES.of(c.get("system"), c.get("code")),
                      "added": a is not None, "rule": (a or {}).get("rule"), "stage1": (a or {}).get("stage1-id")})
    replaced = []
    for e in ext(cc, REPLACED):
        for c in (e.get("valueCodeableConcept") or {}).get("coding") or []:
            replaced.append({"system": c.get("system"), "sys": short_sys(c.get("system")), "code": c.get("code"),
                             "display": c.get("display")})
    return {"final": final, "replaced": replaced, "text": cc.get("text")}


def cc_name(d: dict) -> str:
    names = [c["name"] or c["display"] for c in d["final"] if c["added"] and (c["name"] or c["display"])]
    if names:
        return " + ".join(dict.fromkeys(names))
    for c in d["final"]:
        if c["display"] or c["name"]:
            return c["display"] or c["name"]
    if d["text"]:
        return d["text"]
    for c in d["replaced"]:
        if c["display"]:
            return c["display"]
    for c in d["final"] + d["replaced"]:
        if c["code"]:
            return c["code"]
    return "(no code)"


def cc_original_name(d: dict) -> str | None:
    """The record's own words for the term (before the HDS build): text, else a replaced coding's display."""
    for c in d["replaced"]:
        if c["display"]:
            return c["display"]
    if d["text"]:
        return d["text"]
    for c in d["replaced"]:
        if c["code"]:
            return c["code"]
    return None


def cc_key(d: dict, name: str) -> str:
    codes = [f'{c["sys"]}:{c["code"]}' for c in d["final"] if c["code"]]
    if codes:
        return "|".join(sorted(set(codes)))
    return "text:" + name.lower()


def cc_code_text(d: dict) -> str:
    return " + ".join(f'{c["sys"]} {c["code"]}' for c in d["final"] if c["code"])


def coding_disp(cc: dict | None) -> str | None:
    if not cc:
        return None
    for c in cc.get("coding") or []:
        if c.get("display") or c.get("code"):
            return c.get("display") or c.get("code")
    return cc.get("text")


def qty(q: dict | None) -> str | None:
    if not q or q.get("value") is None:
        return None
    v = q["value"]
    if isinstance(v, float):
        v = float(f"{v:.6g}")
        if v.is_integer():
            v = int(v)
    return f'{v} {q.get("unit") or q.get("code") or ""}'.strip()


# ---------------------------------------------------------------------------------------------------------- resources
def ref_id(ref: str) -> tuple[str, str]:
    if ref.startswith("urn:uuid:"):
        return "", ref[9:]
    if "/" in ref:
        t, i = ref.rsplit("/", 1)
        return t.rsplit("/", 1)[-1], i
    return "", ref


def walk_refs(o, path: str, out: list) -> None:
    if isinstance(o, dict):
        r = o.get("reference")
        if isinstance(r, str):
            out.append((path.lstrip("."), *ref_id(r)))
        for k, v in o.items():
            if k != "extension":
                walk_refs(v, f"{path}.{k}", out)
    elif isinstance(o, list):
        for v in o:
            walk_refs(v, path, out)


def first_date(r: dict) -> tuple[str | None, str | None]:
    for k in ("effectiveDateTime", "performedDateTime", "authoredOn", "dateAsserted", "whenHandedOver", "issued"):
        if r.get(k):
            return r[k], None
    for k in ("effectivePeriod", "performedPeriod", "period"):
        if r.get(k):
            return r[k].get("start"), r[k].get("end")
    c = r.get("collection") or {}
    if c.get("collectedDateTime"):
        return c["collectedDateTime"], None
    return None, None


def summarise(r: dict, meds: dict) -> dict:
    """The few fields shown in lists: name, code, value, date, sub-kind. The whole resource stays in `raw`."""
    t = r["resourceType"]
    prof = ((r.get("meta") or {}).get("profile") or [""])[0].rsplit("/", 1)[-1]
    s = {"sub": SUBTYPE.get(prof, ""), "status": r.get("status")}
    s["date"], s["end"] = first_date(r)
    cc = None
    if t in ("Condition", "Procedure", "Observation", "Medication"):
        cc = r.get("code")
    elif t.startswith("Medication"):
        cc = r.get("medicationCodeableConcept")
        if cc is None and r.get("medicationReference"):
            m = meds.get(ref_id(r["medicationReference"]["reference"])[1])
            cc = (m or {}).get("code")
            s["via_medication"] = True
    elif t == "Specimen":
        cc = r.get("type")
    if t == "Patient":
        nm = (r.get("name") or [{}])[0]
        s["name"] = nm.get("family") or r.get("id")
        s["key"] = "patient"
        s["value"] = f'{r.get("gender", "")}, born {r.get("birthDate", "?")}'
        return s
    if t == "Encounter":
        sysv = ((r.get("identifier") or [{}])[0].get("system") or "").rsplit("/", 1)[-1]
        s["sub"] = ENC_SUB.get(sysv, "Encounter")
        cls = r.get("class") or {}
        typ = coding_disp((r.get("type") or [None])[0])
        s["name"] = s["sub"] + (f" · {cls.get('display') or cls.get('code')}" if cls else "")
        h = r.get("hospitalization") or {}
        parts = [typ, coding_disp(h.get("admitSource")), coding_disp(h.get("dischargeDisposition"))]
        s["value"] = " → ".join(p for p in parts[1:] if p) or typ
        s["key"] = "enc:" + s["sub"]
        s["code"] = ((r.get("identifier") or [{}])[0].get("value"))
        return s
    d = decode_cc(cc)
    s["name"] = cc_name(d)
    orig = cc_original_name(d)
    if orig and orig.lower() != s["name"].lower():
        s["orig"] = orig
    s["code"] = cc_code_text(d)
    s["key"] = t + "|" + cc_key(d, s["name"])
    s["coded"] = any(c["added"] for c in d["final"])
    if t == "Observation":
        v = None
        if "valueQuantity" in r:
            v = qty(r["valueQuantity"])
            rr = (r.get("referenceRange") or [{}])[0]
            x = r["valueQuantity"].get("value")
            lo, hi = (rr.get("low") or {}).get("value"), (rr.get("high") or {}).get("value")
            if x is not None and lo is not None and x < lo:
                s["flag"] = "L"
            elif x is not None and hi is not None and x > hi:
                s["flag"] = "H"
            if lo is not None or hi is not None:
                s["range"] = f'{lo if lo is not None else ""}–{hi if hi is not None else ""}'
        elif "valueString" in r:
            v = r["valueString"]
        elif "valueDateTime" in r:
            v = r["valueDateTime"]
        elif "valueCodeableConcept" in r:
            v = coding_disp(r["valueCodeableConcept"])
        elif r.get("component"):
            v = "; ".join(f'{coding_disp(c.get("code"))}: {qty(c.get("valueQuantity")) or c.get("valueString") or coding_disp(c.get("valueCodeableConcept")) or ""}'
                          for c in r["component"])
        elif r.get("dataAbsentReason"):
            v = "absent: " + (coding_disp(r["dataAbsentReason"]) or "")
        s["value"] = v
        f = ext(r, FINDING)
        if f:
            fd = decode_cc(f[0].get("valueCodeableConcept"))
            s["finding"] = cc_name(fd)
    elif t == "MedicationAdministration":
        dz = r.get("dosage") or {}
        bits = [qty(dz.get("dose")), qty(dz.get("rateQuantity")) and (qty(dz.get("rateQuantity")) + " rate"),
                coding_disp(dz.get("route")), coding_disp(dz.get("method"))]
        s["value"] = " · ".join(b for b in bits if b)
    elif t in ("MedicationRequest", "MedicationDispense"):
        di = (r.get("dosageInstruction") or [{}])[0]
        dq = ((di.get("doseAndRate") or [{}])[0]).get("doseQuantity")
        bits = [qty(dq), coding_disp(di.get("route")), coding_disp((di.get("timing") or {}).get("code"))]
        s["value"] = " · ".join(b for b in bits if b) or di.get("text")
    elif t == "Procedure":
        s["value"] = coding_disp((r.get("bodySite") or [None])[0])
    elif t == "Condition":
        s["value"] = coding_disp((r.get("category") or [None])[0])
    elif t == "Medication":
        ing = r.get("ingredient") or []
        s["value"] = f"{len(ing)} ingredients" if ing else None
    elif t == "Specimen":
        s["value"] = ((r.get("identifier") or [{}])[0]).get("value")
    return s


SCHEMA = """
CREATE TABLE patients (pid TEXT PRIMARY KEY, rid TEXT, mrn TEXT, gender TEXT, birth TEXT, deceased TEXT, race TEXT,
  ethnicity TEXT, marital TEXT, language TEXT, first TEXT, last TEXT, n_res INTEGER, counts TEXT);
CREATE TABLE res (pid TEXT, rid TEXT, rtype TEXT, sub TEXT, date TEXT, enc TEXT, ckey TEXT, name TEXT, brief TEXT,
  raw BLOB, PRIMARY KEY (pid, rid)) WITHOUT ROWID;
CREATE TABLE refs (pid TEXT, src TEXT, dst TEXT, dtype TEXT, path TEXT);
CREATE TABLE concepts (ckey TEXT PRIMARY KEY, rtype TEXT, name TEXT, code TEXT, n_pat INTEGER, n_res INTEGER);
CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE names (system TEXT, code TEXT, name TEXT, PRIMARY KEY (system, code)) WITHOUT ROWID;
"""
INDEXES = """
CREATE INDEX refs_dst ON refs (pid, dst);
CREATE INDEX refs_src ON refs (pid, src);
CREATE INDEX res_type ON res (pid, rtype, sub, ckey);
CREATE INDEX res_key ON res (ckey, pid);
CREATE INDEX res_enc ON res (pid, enc);
"""


def ext_text(r: dict, suffix: str) -> str | None:
    for e in r.get("extension") or []:
        if e.get("url", "").endswith(suffix):
            for x in e.get("extension") or []:
                if x.get("url") == "text":
                    return x.get("valueString")
            return e.get("valueCode")
    return None


def build(zip_path: Path, out: Path) -> None:
    t0 = time.time()
    NAMES.load()
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    db = sqlite3.connect(tmp)
    db.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;" + SCHEMA)
    z = zipfile.ZipFile(zip_path)
    bundles = sorted(n for n in z.namelist() if "/bundles/" in n and n.endswith(".json.gz"))
    derived = {Path(n).name: n for n in z.namelist() if "/derived/" in n and n.endswith(".json.gz")}
    total = 0
    for k, name in enumerate(bundles, 1):
        pid = Path(name).name.removesuffix(".json.gz")
        b = json.loads(gzip.decompress(z.read(name)))
        res = [e["resource"] for e in b.get("entry", [])]
        meds = {r["id"]: r for r in res if r["resourceType"] == "Medication"}
        encs = {r["id"]: r for r in res if r["resourceType"] == "Encounter"}
        rows, refs = [], []
        patient = next(r for r in res if r["resourceType"] == "Patient")
        counts: dict[str, int] = {}
        for r in res:
            s = summarise(r, meds)
            rl: list = []
            walk_refs(r, "", rl)
            enc = next((i for p, t, i in rl if t == "Encounter" and p in ("encounter", "context")), None)
            if s.get("date") is None and enc in encs:  # Condition: the date of its encounter
                s["date"] = (encs[enc].get("period") or {}).get("start")
                s["date_from"] = "encounter"
            t = r["resourceType"]
            counts[t] = counts.get(t, 0) + 1
            for p, dt, di in rl:
                refs.append((pid, r["id"], di, dt, p))
            brief = {k2: v for k2, v in s.items() if v not in (None, "", False)}
            rows.append((pid, r["id"], t, s.get("sub") or "", s.get("date"), enc, s.get("key"), s.get("name"),
                         json.dumps(brief, ensure_ascii=False), zlib.compress(json.dumps(r, ensure_ascii=False).encode(), 6)))
        # derived facts: facts no resource carries, linked to the patient and the stay they were read in
        dn = derived.get(Path(name).name)
        if dn:
            facts = json.loads(gzip.decompress(z.read(dn))).get("facts", [])
            for j, f in enumerate(facts):
                pred, _, obj = f["fact"].partition("|")
                c = f.get("code") or {}
                nm = NAMES.of(c.get("system"), c.get("code")) or next(
                    (NAMES.of_stage1(x) for x in f.get("stage1_ids") or [] if NAMES.of_stage1(x)), None) or obj.removeprefix("words:")
                rid = f"derived-{j:05d}"
                code = f'{short_sys(c.get("system"))} {c.get("code")}' if c else ""
                stay = f.get("stay")
                brief = {"sub": pred, "name": f"{pred}: {nm}", "code": code, "words_only": f.get("words_only"),
                         "rule": f.get("rule"), "key": f"DerivedFact|{pred}|{code or obj}"}
                st = encs.get(stay)
                if st:
                    brief["date"] = (st.get("period") or {}).get("start")
                    brief["date_from"] = "encounter"
                raw = {"resourceType": "DerivedFact", "id": rid, "patient": pid, **f,
                       "subject": {"reference": f"Patient/{patient['id']}"}, "stay": {"reference": f"Encounter/{stay}"}}
                rows.append((pid, rid, "DerivedFact", pred, brief.get("date"), stay if st else None, brief["key"],
                             brief["name"], json.dumps(brief, ensure_ascii=False),
                             zlib.compress(json.dumps(raw, ensure_ascii=False).encode(), 6)))
                refs.append((pid, rid, patient["id"], "Patient", "subject"))
                if stay:
                    refs.append((pid, rid, stay, "Encounter", "stay"))
                counts["DerivedFact"] = counts.get("DerivedFact", 0) + 1
        dates = sorted(x[4] for x in rows if x[4] and x[2] == "Encounter") or sorted(x[4] for x in rows if x[4])
        mar = (patient.get("maritalStatus") or {}).get("coding") or [{}]
        lang = (((patient.get("communication") or [{}])[0].get("language") or {}).get("coding") or [{}])[0].get("code")
        db.execute("INSERT INTO patients VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            pid, patient["id"], (patient.get("identifier") or [{}])[0].get("value"), patient.get("gender"),
            patient.get("birthDate"), patient.get("deceasedDateTime"), ext_text(patient, "us-core-race"),
            ext_text(patient, "us-core-ethnicity"), mar[0].get("code"), lang, dates[0] if dates else None,
            dates[-1] if dates else None, len(rows), json.dumps(counts)))
        db.executemany("INSERT INTO res VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
        db.executemany("INSERT INTO refs VALUES (?,?,?,?,?)", refs)
        total += len(rows)
        print(f"\r  {k}/{len(bundles)} patients · {total:,} rows · {time.time() - t0:.0f}s", end="", flush=True)
    print("\n  indexing …", flush=True)
    db.executescript(INDEXES)
    db.execute("""INSERT INTO concepts SELECT ckey, rtype, name, json_extract(brief,'$.code'),
                  COUNT(DISTINCT pid), COUNT(*) FROM res WHERE ckey IS NOT NULL AND rtype NOT IN ('Patient')
                  GROUP BY ckey""")
    db.executemany("INSERT INTO names VALUES (?,?,?)", [(a, b, n) for (a, b), n in NAMES.used.items()])
    db.execute("INSERT INTO meta VALUES ('source', ?)", (zip_path.name,))
    db.execute("INSERT INTO meta VALUES ('built', ?)", (time.strftime("%Y-%m-%d %H:%M"),))
    db.execute("INSERT INTO meta VALUES ('snomed', ?)", (SNOMED_DIR.name if SNOMED_DIR else "",))
    db.commit()
    db.execute("VACUUM")
    db.close()
    tmp.replace(out)
    print(f"  done: {out} ({out.stat().st_size / 1e6:.0f} MB) in {time.time() - t0:.0f}s", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default=str(DEFAULT_ZIP) if DEFAULT_ZIP else None)
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    a = ap.parse_args()
    if not a.zip or not Path(a.zip).exists():
        sys.exit("HDS coded bundle zip not found (pass --zip)")
    build(Path(a.zip), Path(a.out))


if __name__ == "__main__":
    main()
