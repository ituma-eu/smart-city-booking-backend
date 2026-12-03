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

module.exports = { planBackfill, inRegion };
