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
const norm = (v) =>
  String(v || "")
    .trim()
    .toLowerCase();

const toPoint = (lat, lng) => ({ type: "Point", coordinates: [lng, lat] });

const sourceCollectionOf = (o) =>
  o.branchId ? "company_branches" : "companies";
const sourceIdOf = (o) => o.branchId || o.companyId;
const orNull = (v) => (v === undefined ? null : v);
const addressOf = (e) => ({
  street: e.street,
  postalCode: e.postalCode,
  city: e.city,
});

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
    const address = addressOf(entity);
    const miss = (reason, displayName) =>
      misses.push({
        collection,
        id: entity.id,
        name: entity.name,
        address,
        reason,
        ...(displayName ? { displayName } : {}),
      });
    if (
      !filled(entity.street) ||
      !filled(entity.postalCode) ||
      !filled(entity.city)
    ) {
      return miss("no-address");
    }
    const hit = await geocode(address);
    if (!hit || !Number.isFinite(hit.lat) || !Number.isFinite(hit.lng)) {
      return miss("no-hit");
    }
    if (!inRegion(hit.lat, hit.lng))
      return miss("outside-region", hit.displayName);
    if (
      filled(hit.postcode) &&
      hit.postcode.trim() !== entity.postalCode.trim()
    ) {
      return miss("postcode-mismatch", hit.displayName);
    }
    const location = toPoint(hit.lat, hit.lng);
    known.set(key, location);
    updates.push({
      collection,
      id: entity.id,
      name: entity.name,
      address,
      displayName: hit.displayName || "",
      postcodeVerified: filled(hit.postcode),
      location,
      // the values the plan was computed from; the write is guarded with them
      plannedFrom: {
        street: orNull(entity.street),
        postalCode: orNull(entity.postalCode),
        city: orNull(entity.city),
      },
    });
  };

  for (const c of companies) await resolveAddress("companies", c);
  for (const b of branches) await resolveAddress("company_branches", b);

  const companyById = new Map(companies.map((c) => [c.id, c]));
  const branchById = new Map(branches.map((b) => [b.id, b]));

  for (const o of offers) {
    if (hasLocation(o)) continue;
    // An offer of a branch gets the branch position; an offer of the head
    // office (branchId "" / missing) the company position. A branch without a
    // position is never replaced by the head office, that would put the pin in
    // the wrong place.
    const source = o.branchId
      ? branchById.get(o.branchId)
      : companyById.get(o.companyId);
    const sourceKey = o.branchId
      ? `company_branches:${o.branchId}`
      : `companies:${o.companyId}`;
    const location =
      source && o.branchId && source.companyId !== o.companyId
        ? null
        : source && known.get(sourceKey);
    if (!location) {
      misses.push({
        collection: "offers",
        id: o.id,
        name: o.title || o.name || "",
        reason: "no-source",
      });
      continue;
    }

    // An offer whose address differs from its source is only reported, never
    // positioned: somebody has to decide which of the two is right.
    let divergent = false;
    for (const field of ["city", "postalCode", "districtId"]) {
      if (
        filled(o[field]) &&
        filled(source[field]) &&
        norm(o[field]) !== norm(source[field])
      ) {
        divergent = true;
        divergences.push({
          offerId: o.id,
          title: o.title || "",
          field,
          offerValue: o[field],
          sourceValue: source[field],
          sourceName: source.name,
          address: addressOf(source),
        });
      }
    }
    if (divergent) continue;
    updates.push({
      collection: "offers",
      id: o.id,
      name: o.title || "",
      sourceName: source.name,
      address: addressOf(source),
      location,
      sourceCollection: o.branchId ? "company_branches" : "companies",
      sourceId: o.branchId || o.companyId,
      // true: the source is positioned by this same plan; false: it already had a position
      sourcePlanned: updates.some(
        (u) => u.collection === sourceCollectionOf(o) && u.id === sourceIdOf(o),
      ),
      plannedFrom: {
        companyId: orNull(o.companyId),
        branchId: o.branchId || "",
        city: orNull(o.city),
        postalCode: orNull(o.postalCode),
        districtId: orNull(o.districtId),
      },
    });
  }

  return { updates, misses, divergences };
}

// Filter of the guarded write: the entity must still be unpositioned AND still
// hold the values the plan was computed from.
function writeFilter(tenantId, update) {
  const filter = {};
  for (const [key, value] of Object.entries(update.plannedFrom)) {
    filter[key] = value;
  }
  // fixed keys last: nothing from the plan can override them
  filter.tenantId = tenantId;
  filter.id = update.id;
  filter.location = null;
  // a head-office offer may have an empty, null or missing branchId
  if (update.collection === "offers" && filter.branchId === "") {
    filter.branchId = { $in: ["", null] };
  }
  return filter;
}

const PLAN_VERSION = 1;

function serializePlan({ tenant, target, createdAt, plan }) {
  return JSON.stringify(
    {
      version: PLAN_VERSION,
      tenant,
      target,
      createdAt,
      updates: plan.updates,
      misses: plan.misses,
      divergences: plan.divergences,
    },
    null,
    2,
  );
}

// Parses and validates a plan file for --apply. Throws before any write.
function parsePlan(text, tenant) {
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new Error("Plan file is not valid JSON");
  }
  if (!plan || plan.version !== PLAN_VERSION) {
    throw new Error("Plan file has an unsupported version");
  }
  if (plan.tenant !== tenant) {
    throw new Error(`Plan is for tenant "${plan.tenant}", not "${tenant}"`);
  }
  if (typeof plan.target !== "string" || typeof plan.createdAt !== "string") {
    throw new Error("Plan file lacks target or createdAt");
  }
  if (
    !Array.isArray(plan.updates) ||
    !Array.isArray(plan.misses) ||
    !Array.isArray(plan.divergences)
  ) {
    throw new Error("Plan file lacks updates, misses or divergences");
  }
  const PLANNED_FROM_KEYS = {
    companies: ["street", "postalCode", "city"],
    company_branches: ["street", "postalCode", "city"],
    offers: ["companyId", "branchId", "city", "postalCode", "districtId"],
  };
  const seen = new Set();
  for (const u of plan.updates) {
    const bad = (why) => {
      throw new Error(
        `Plan file contains an invalid update (${u && u.id}): ${why}`,
      );
    };
    if (!u || typeof u !== "object") bad("not an object");
    if (!COLLECTIONS.includes(u.collection)) bad("unknown collection");
    if (typeof u.id !== "string" || u.id === "") bad("missing id");
    if (seen.has(`${u.collection}:${u.id}`)) bad("duplicate");
    seen.add(`${u.collection}:${u.id}`);
    if (
      !isPoint(u.location) ||
      !inRegion(u.location.coordinates[1], u.location.coordinates[0])
    ) {
      bad("location is not a Point inside the region");
    }
    const pf = u.plannedFrom;
    if (!pf || typeof pf !== "object" || Array.isArray(pf))
      bad("no plannedFrom");
    const allowed = PLANNED_FROM_KEYS[u.collection];
    const keys = Object.keys(pf);
    if (
      keys.length !== allowed.length ||
      !keys.every((k) => allowed.includes(k))
    ) {
      bad("plannedFrom keys are not exactly the expected ones");
    }
    if (!keys.every((k) => pf[k] === null || typeof pf[k] === "string")) {
      bad("plannedFrom values must be strings or null");
    }
    if (u.collection === "offers") {
      const isHead = pf.branchId === "";
      if (typeof pf.companyId !== "string" || pf.companyId === "")
        bad("no companyId");
      if (pf.branchId === null) bad("branchId must be a string");
      if (
        u.sourceCollection !== (isHead ? "companies" : "company_branches") ||
        u.sourceId !== (isHead ? pf.companyId : pf.branchId)
      ) {
        bad("source does not match the offer");
      }
      const sourceUpdate = plan.updates.find(
        (x) => x && x.collection === u.sourceCollection && x.id === u.sourceId,
      );
      if (u.sourcePlanned === true) {
        if (
          !sourceUpdate ||
          JSON.stringify(sourceUpdate.location) !== JSON.stringify(u.location)
        ) {
          bad("location differs from the planned position of its source");
        }
      } else if (u.sourcePlanned !== false || sourceUpdate) {
        bad("inconsistent source marker");
      }
    }
  }
  return plan;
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
        throw new Error(
          `Log line ${i + 1}: "new" is not a valid GeoJSON Point`,
        );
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
  if (!hosts.split(",").every((h) => /^[A-Za-z0-9._-]+(:\d+)?$/.test(h)))
    return unparseable;
  if (!/^[A-Za-z0-9._-]*$/.test(db)) return unparseable;
  return `${hosts}/${db || "(no database)"}`;
}

module.exports = {
  planBackfill,
  inRegion,
  writeFilter,
  serializePlan,
  parsePlan,
  revertEntriesFromLog,
  describeTarget,
};
