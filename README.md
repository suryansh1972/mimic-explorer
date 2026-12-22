# MIMIC patient explorer

A local, read-only browser for the 100 HDS coded MIMIC-IV demo FHIR bundles
(`HDS_mimic_iv_demo_coded_fhir_*.zip`): 935,972 FHIR resources + 10,069 derived facts, 2.0 M references.
Every relationship shown is a FHIR reference in a bundle (or the stay a derived fact names). Nothing is inferred.

## Run

    ./run.sh                 # http://127.0.0.1:8766
    ./run.sh --port 9000
    ./run.sh --rebuild       # rebuild the index (e.g. after a new HDS build)
    ./run.sh --zip FILE      # another HDS coded bundle zip (default: the newest one in HDX/)

The first start builds `index/mimic.sqlite` (about 2–3 min, ~2.2 GB); later starts take about a second.
The server uses only the Python standard library and listens on 127.0.0.1 only. Building the index also reads
the local SNOMED CT RF2 release and, if `polars` is installed, the OptimusKG explorer's node names.

## Prebuilt data

`index/` is not in git: it is large, and generated from the HDS coded bundle zip. To skip the build, unzip the prebuilt
index into this folder (`unzip mimic-explorer-index.zip` gives `index/`), then `./run.sh`.

## Use

- **Home**: every patient in a sortable table (sex, age at first stay, admissions / ICU / ED stays, diagnoses,
  records) and a map of all patients. Click one to open it.
- **Patient graph**: the patient in the centre, one box per kind of record (Encounter, Condition, Observation,
  Medication administration…). Click a box to show its sub-kinds (Lab results, ICU chart events, ED vital signs…),
  then their **concepts** (e.g. *Hemoglobin ×106*, with the latest value and a high/low flag).
- **Concept panel**: every value of that concept for the patient, plotted over time with the reference range.
- **Record panel**: every attribute of the resource (flattened), its codes (the final code with the HDS rule
  that chose it, and the hospital's original codes it replaced), references out, what references it, and the raw JSON.
- Click a reference, or **Centre on this record**, to put any record in the centre. This follows chains such as
  administration → request → medication → ingredients, or observation → specimen.
- **Timeline**: hospital admissions, ED visits and ICU stays over time (scroll to zoom, drag to pan). ED and ICU
  stays are nested under their admission, with each stay's diagnoses.
- **Search** (top) finds a patient by id or MRN, or a diagnosis, drug or test across **all** patients, then lists
  every patient who has it.
- Links can be shared: `#patient/MIMIC-00007`, `#timeline/MIMIC-00007`, `#res/<patient>/<resource id>`,
  `#concept/<key>`.

## Names

The HDS build writes no display text for the codes it adds. For display only, names come from the local
SNOMED CT release (US preferred term), OptimusKG (HPO, ChEMBL, MONDO…), or else the record's own words or the
display of a replaced code. Where they differ, the record's own wording is shown as "Record wrote".
SNOMED CT content is licensed: keep the index to appropriately licensed users.

## Files

- `build_index.py`: reads the zip and writes `index/mimic.sqlite` (tables `patients`, `res` with each resource
  whole and zlib-compressed, `refs`, `concepts`, `names`).
- `server.py`: HTTP server and JSON API (`/api/meta`, `patients`, `search`, `concept`, `node`, `resource`,
  `concepts`, `items`, `byconcept`, `find`, `timeline`).
- `static/`: the page (plain JavaScript, no external libraries or network calls).
