# Third-party data

## Higher-education institution directory

- **Dataset:** All Colleges / All Universities as per the AISHE Dashboard
  (AISHE Institutional Directory).
- **Publisher:** Department of Higher Education, Ministry of Education,
  Government of India.
- **Official source:** <https://dashboard.aishe.gov.in/hedirectory/>
- **Licence:** Open Government Licence – India (Government Open Data Licence).
- **Retrieved:** 30 November 2026.
- **Retrieval route:** the AIKosh download requires a signed-in session, so the
  snapshot was read from the public JSON mirror
  <https://github.com/brahmjotsingh0/aishe-institutions-list>
  (same AISHE records: AISHE code, institution name, state, district).
- **What we use:** institution name, state and district. District is shown as
  the city. Nothing else from the dataset is stored.
- **Regenerate:** `node scripts/collect-colleges.mjs --input <dump.json>`
  rewrites `lib/db/seed/colleges-extra.json` and `public/data/colleges.json`.
  The hand-picked first 120 rows and their ids are preserved exactly.

The AISHE data is used for a college picker only; it is not a claim of
affiliation, accreditation or current status for any institution.
