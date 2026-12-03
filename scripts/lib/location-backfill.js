// Pure planning for the one-off coordinate backfill. No database, no network:
// the caller passes the data and a `geocode` function.

function inRegion(lat, lng) {
  return lat >= 53.3 && lat <= 55.1 && lng >= 7.8 && lng <= 11.4;
}

const filled = (v) => typeof v === "string" && v.trim() !== "";
const hasLocation = (x) =>
  !!x.location &&
  Array.isArray(x.location.coordinates) &&
  x.location.coordinates.length === 2;
const norm = (v) => String(v || "").trim().toLowerCase();

const toPoint = (lat, lng) => ({ type: "Point", coordinates: [lng, lat] });

async function planBackfill({ companies, branches, offers, geocode }) {
  const updates = [];
  const misses = [];
  const divergences = [];
  // collection:id -> location that is known (existing or freshly planned)
  const known = new Map();

  const resolveAddress = async (collection, entity) => {
    const key = `${collection}:${entity.id}`;
    if (hasLocation(entity)) {
      known.set(key, entity.location);
      return;
    }
    const miss = (reason) =>
      misses.push({ collection, id: entity.id, name: entity.name, reason });
    if (!filled(entity.street) || !filled(entity.postalCode) || !filled(entity.city)) {
      return miss("no-address");
    }
    const hit = await geocode({
      street: entity.street,
      postalCode: entity.postalCode,
      city: entity.city,
    });
    if (!hit || !Number.isFinite(hit.lat) || !Number.isFinite(hit.lng)) {
      return miss("no-hit");
    }
    if (!inRegion(hit.lat, hit.lng)) return miss("outside-region");
    const location = toPoint(hit.lat, hit.lng);
    known.set(key, location);
    updates.push({ collection, id: entity.id, location });
  };

  for (const c of companies) await resolveAddress("companies", c);
  for (const b of branches) await resolveAddress("company_branches", b);

  const companyById = new Map(companies.map((c) => [c.id, c]));
  const branchById = new Map(branches.map((b) => [b.id, b]));

  for (const o of offers) {
    if (hasLocation(o)) continue;
    // An offer of a branch gets the branch position; an offer of the head
    // office (branchId "") the company position. A branch without a position
    // is never replaced by the head office, that would put the pin in the
    // wrong place.
    const source = o.branchId
      ? branchById.get(o.branchId)
      : companyById.get(o.companyId);
    const sourceKey = o.branchId
      ? `company_branches:${o.branchId}`
      : `companies:${o.companyId}`;
    const location =
      source && source.companyId !== undefined && o.branchId && source.companyId !== o.companyId
        ? null
        : source && known.get(sourceKey);
    if (!location) {
      misses.push({ collection: "offers", id: o.id, name: o.title || o.name || "", reason: "no-source" });
      continue;
    }

    // An offer whose address differs from its source is only reported, never
    // positioned: somebody has to decide which of the two is right.
    let divergent = false;
    for (const field of ["city", "postalCode", "districtId"]) {
      if (filled(o[field]) && filled(source[field]) && norm(o[field]) !== norm(source[field])) {
        divergent = true;
        divergences.push({
          offerId: o.id,
          field,
          offerValue: o[field],
          sourceValue: source[field],
        });
      }
    }
    if (divergent) continue;
    updates.push({
      collection: "offers",
      id: o.id,
      location,
      sourceCollection: o.branchId ? "company_branches" : "companies",
      sourceId: o.branchId || o.companyId,
    });
  }

  return { updates, misses, divergences };
}

const COLLECTIONS = ["companies", "company_branches", "offers"];

const isPoint = (v) =>
  !!v &&
  v.type === "Point" &&
  Array.isArray(v.coordinates) &&
  v.coordinates.length === 2 &&
  v.coordinates.every((n) => typeof n === "number" && Number.isFinite(n));

// A log holds exactly one apply run (the CLI refuses to append to an existing
// log), so a not-applied line can never suppress another run's write.
// Parses the JSONL log into the entries that may be reverted. Throws on any
// malformed line, unknown collection or invalid Point, so the caller can abort
// before the first write. Entries marked "not-applied" are skipped.
function revertEntriesFromLog(lines) {
  const parsed = [];
  lines
    .filter((l) => l.trim() !== "")
    .forEach((line, i) => {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Error(`Log line ${i + 1} is not valid JSON`);
      }
      if (!entry || !COLLECTIONS.includes(entry.collection)) {
        throw new Error(`Log line ${i + 1}: unknown collection`);
      }
      if (typeof entry.id !== "string" || entry.id === "") {
        throw new Error(`Log line ${i + 1}: missing id`);
      }
      if (entry.status === "not-applied") {
        parsed.push({ ...entry, notApplied: true });
        return;
      }
      if (!isPoint(entry.new)) {
        throw new Error(`Log line ${i + 1}: "new" is not a valid GeoJSON Point`);
      }
      parsed.push(entry);
    });
  const notApplied = new Set(
    parsed.filter((e) => e.notApplied).map((e) => `${e.collection}:${e.id}`),
  );
  return parsed.filter(
    (e) => !e.notApplied && !notApplied.has(`${e.collection}:${e.id}`),
  );
}

// Host(s) and database of a MongoDB URL for display. Never returns credentials
// (everything up to the last "@") or the query string.
function describeTarget(dbUrl) {
  const unparseable = "(unparseable DB_URL)";
  if (typeof dbUrl !== "string") return unparseable;
  const m = /^mongodb(?:\+srv)?:\/\/(.*)$/s.exec(dbUrl.trim());
  if (!m) return unparseable;
  // Drop everything up to the LAST "@" of the whole string first (credentials
  // may contain "?", "/" or "@"), only then strip the query and split.
  const afterAuth = m[1].slice(m[1].lastIndexOf("@") + 1);
  const rest = afterAuth.split("?")[0];
  const slash = rest.indexOf("/");
  const hosts = slash === -1 ? rest : rest.slice(0, slash);
  const db = slash === -1 ? "" : rest.slice(slash + 1);
  if (rest.includes("@")) return unparseable;
  if (!hosts.split(",").every((h) => /^[A-Za-z0-9._-]+(:\d+)?$/.test(h))) return unparseable;
  if (!/^[A-Za-z0-9._-]*$/.test(db)) return unparseable;
  return `${hosts}/${db || "(no database)"}`;
}

module.exports = { planBackfill, inRegion, revertEntriesFromLog, describeTarget };
