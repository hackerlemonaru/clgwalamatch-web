#!/usr/bin/env node
/**
 * Build the college list from the official AISHE institution directory.
 *
 * Source: Ministry of Education, AISHE Institutional Directory
 *         (dashboard.aishe.gov.in/hedirectory), Open Government Licence – India.
 * Retrieved through a public JSON mirror because the AIKosh download requires
 * a signed-in session; re-run this script against a fresh dump whenever the
 * government publishes a new one:
 *
 *   node scripts/collect-colleges.mjs --input /path/to/institutions.json
 *   AISHE_JSON_URL=https://… node scripts/collect-colleges.mjs
 *
 * Outputs:
 *   public/data/colleges.json        — compact [id, name, city, state] tuples
 *   lib/db/seed/colleges-extra.json  — only with --seed; the app materializes
 *                                      a picked college on demand, so the
 *                                      default build does not duplicate 70k
 *                                      rows into a seed file.
 *
 * The first 120 ids never move: they are parsed out of the existing seed and
 * re-emitted verbatim, so the append-only contract survives every refresh.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SEED = path.join(ROOT, "lib/db/seed/colleges.ts");
const EXTRA = path.join(ROOT, "lib/db/seed/colleges-extra.json");
const PUBLIC = path.join(ROOT, "public/data/colleges.json");

const DEFAULT_URL =
  "https://raw.githubusercontent.com/brahmjotsingh0/aishe-institutions-list/main/data/institutions.json";

/** City → metro bucket. Anything unmapped falls back to its state capital. */
const CITY_METRO = {
  "new delhi": "Delhi NCR", delhi: "Delhi NCR", noida: "Delhi NCR", gurugram: "Delhi NCR",
  gurgaon: "Delhi NCR", faridabad: "Delhi NCR", ghaziabad: "Delhi NCR", meerut: "Delhi NCR",
  mumbai: "Mumbai", "mumbai suburban": "Mumbai", thane: "Mumbai", "thane palghar": "Mumbai",
  pune: "Pune", bengaluru: "Bengaluru", bangalore: "Bengaluru", "bengaluru urban": "Bengaluru",
  chennai: "Chennai", kanchipuram: "Chennai", chengalpattu: "Chennai",
  kolkata: "Kolkata", "north 24 parganas": "Kolkata", "south 24 parganas": "Kolkata",
  howrah: "Kolkata", hyderabad: "Hyderabad", "rangareddy": "Hyderabad", secunderabad: "Hyderabad",
  ahmedabad: "Ahmedabad", gandhinagar: "Ahmedabad", jaipur: "Jaipur", chandigarh: "Chandigarh",
  mohali: "Chandigarh", panchkula: "Chandigarh", lucknow: "Lucknow", kanpur: "Kanpur",
  "kanpur nagar": "Kanpur", indore: "Indore", bhopal: "Bhopal", patna: "Patna",
  kochi: "Kochi", ernakulam: "Kochi", coimbatore: "Coimbatore", madurai: "Madurai",
  nagpur: "Nagpur", surat: "Surat", visakhapatnam: "Visakhapatnam", vijayawada: "Vijayawada",
  bhubaneswar: "Bhubaneswar", khordha: "Bhubaneswar", guwahati: "Guwahati", kamrup: "Guwahati",
  "kamrup metropolitan": "Guwahati", dehradun: "Dehradun", varanasi: "Varanasi",
  prayagraj: "Prayagraj", allahabad: "Prayagraj", ranchi: "Ranchi", raipur: "Raipur",
  agra: "Agra", goa: "Goa", "north goa": "Goa", "south goa": "Goa", amritsar: "Amritsar",
  jalandhar: "Jalandhar", ludhiana: "Ludhiana", nashik: "Nashik", aurangabad: "Aurangabad",
  "chhatrapati sambhajinagar": "Aurangabad", mysuru: "Mysuru", mysore: "Mysuru",
  mangaluru: "Mangaluru", "dakshina kannada": "Mangaluru", thiruvananthapuram: "Thiruvananthapuram",
  kozhikode: "Kozhikode", thrissur: "Thrissur", salem: "Salem", tiruchirappalli: "Trichy",
  trichy: "Trichy", warangal: "Warangal", gwalior: "Gwalior", jabalpur: "Jabalpur",
  udaipur: "Udaipur", jodhpur: "Jodhpur", kota: "Kota", rajkot: "Rajkot", vadodara: "Vadodara",
  bhilai: "Raipur", durg: "Raipur", cuttack: "Cuttack", silchar: "Silchar",
  shillong: "Shillong", imphal: "Imphal", agartala: "Agartala", dimapur: "Dimapur",
  kurukshetra: "Chandigarh", rohtak: "Rohtak", hisar: "Hisar", patiala: "Patiala",
  jammu: "Jammu", srinagar: "Srinagar", bhilwara: "Bhilwara", nellore: "Nellore",
  tirupati: "Tirupati", kurnool: "Kurnool", guntur: "Guntur", kakinada: "Kakinada",
  rajahmundry: "Rajahmundry", hubballi: "Hubballi", dharwad: "Hubballi", belagavi: "Belagavi",
  kalaburagi: "Kalaburagi", davangere: "Davangere", tirunelveli: "Tirunelveli",
  vellore: "Vellore", thanjavur: "Thanjavur", puducherry: "Puducherry", pondicherry: "Puducherry",
};

const STATE_CAPITAL = {
  "andhra pradesh": "Vijayawada", "arunachal pradesh": "Itanagar", assam: "Guwahati",
  bihar: "Patna", chhattisgarh: "Raipur", goa: "Goa", gujarat: "Ahmedabad",
  haryana: "Chandigarh", "himachal pradesh": "Shimla", jharkhand: "Ranchi",
  karnataka: "Bengaluru", kerala: "Thiruvananthapuram", "madhya pradesh": "Bhopal",
  maharashtra: "Mumbai", manipur: "Imphal", meghalaya: "Shillong", mizoram: "Aizawl",
  nagaland: "Kohima", odisha: "Bhubaneswar", punjab: "Chandigarh", rajasthan: "Jaipur",
  sikkim: "Gangtok", "tamil nadu": "Chennai", telangana: "Hyderabad", tripura: "Agartala",
  "uttar pradesh": "Lucknow", uttarakhand: "Dehradun", "west bengal": "Kolkata",
  delhi: "Delhi NCR", chandigarh: "Chandigarh", puducherry: "Puducherry",
  "jammu and kashmir": "Jammu", ladakh: "Leh", "andaman and nicobar islands": "Port Blair",
  "dadra and nagar haveli and daman and diu": "Silvassa", lakshadweep: "Kavaratti",
};

const ACRONYMS = new Set([
  "IIT", "NIT", "IIIT", "IIM", "IISER", "NITTE", "SRM", "VIT", "BITS", "UGC", "AICTE",
  "NIFT", "NID", "IIITM", "IIEST", "B.Ed", "M.Ed", "B.Tech", "M.Tech", "MBA", "MCA",
  "BSC", "MSC", "PG", "UG", "KV", "DPI", "SOS", "TGTB", "GNDU", "SSI", "SSO",
]);

function titleCase(value) {
  return String(value)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((word) => {
      const cleaned = word.replace(/[^a-z0-9.&]/g, "");
      if (ACRONYMS.has(word.toUpperCase())) return word.toUpperCase();
      if (/\b(iit|nit|iiit|iim|iiser|aiims|bits|vit|srm|nmims|srm|jntu|jntuk|jntuh)\b/i.test(cleaned)) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function metroFor(city, state) {
  const cityKey = String(city ?? "").toLowerCase().trim();
  const stateKey = String(state ?? "").toLowerCase().trim();
  return CITY_METRO[cityKey] ?? STATE_CAPITAL[stateKey] ?? "Other";
}

/** Extract the hand-picked rows without importing TypeScript. */
function readOriginalRows() {
  const source = readFileSync(SEED, "utf8");
  const tuple =
    /\[\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*(\d+)\s*,?\s*\]/g;
  const rows = [];
  for (const match of source.matchAll(tuple)) {
    rows.push({
      id: rows.length + 1,
      name: JSON.parse(`"${match[1]}"`),
      city: JSON.parse(`"${match[2]}"`),
      state: JSON.parse(`"${match[3]}"`),
      metro: JSON.parse(`"${match[4]}"`),
      studentsApprox: Number(match[5]),
      verified: true,
    });
  }
  if (rows.length === 0) throw new Error("Could not parse any rows from colleges.ts");
  return rows;
}

function norm(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

async function loadSource() {
  const inputArg = process.argv.indexOf("--input");
  const inputPath = inputArg > -1 ? process.argv[inputArg + 1] : process.env.AISHE_JSON;
  if (inputPath) {
    return JSON.parse(readFileSync(inputPath, "utf8"));
  }
  const url = process.env.AISHE_JSON_URL ?? DEFAULT_URL;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`AISHE mirror returned ${response.status}`);
  return response.json();
}

const sourceRows = await loadSource();
if (!Array.isArray(sourceRows)) throw new Error("Source is not an array of institutions");

const originals = readOriginalRows();
const seen = new Set(originals.map((row) => `${norm(row.name)}|${norm(row.city)}`));
const seenNames = new Set(originals.map((row) => norm(row.name)));

const extra = [];
for (const row of sourceRows) {
  const name = titleCase(row.name ?? "");
  const city = titleCase(row.district ?? "") || "Unknown";
  const state = titleCase(row.state ?? "") || "Unknown";
  if (name.length < 3) continue;
  const key = `${norm(name)}|${norm(city)}`;
  if (seen.has(key)) continue;
  // A duplicate name in the same state is almost always a repeated listing.
  const nameKey = `${norm(name)}|${norm(state)}`;
  if (seenNames.has(nameKey)) continue;
  seen.add(key);
  seenNames.add(nameKey);

  extra.push({
    id: originals.length + extra.length + 1,
    name,
    city,
    state,
    metro: metroFor(city, state),
    studentsApprox: null,
    verified: true,
  });
}

extra.sort((a, b) => a.name.localeCompare(b.name));
extra.forEach((row, index) => {
  row.id = originals.length + index + 1;
});

mkdirSync(path.dirname(PUBLIC), { recursive: true });
if (process.argv.includes("--seed")) {
  writeFileSync(EXTRA, `${JSON.stringify(extra)}\n`);
}
writeFileSync(
  PUBLIC,
  JSON.stringify([
    ...originals.map((row) => [row.id, row.name, row.city, row.state]),
    ...extra.map((row) => [row.id, row.name, row.city, row.state]),
  ]),
);

console.log(
  `kept ${originals.length} original rows, appended ${extra.length}, total ${
    originals.length + extra.length
  }`,
);
console.log(
  `wrote ${path.relative(ROOT, PUBLIC)}${process.argv.includes("--seed") ? ` and ${path.relative(ROOT, EXTRA)}` : ""}`,
);
