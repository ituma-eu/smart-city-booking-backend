#!/usr/bin/env node
// One-off: fills in missing map coordinates (location) of companies, branches
// and offers from their existing street addresses. Never overwrites a value:
// writes are guarded by `location: null`.
//
// Dry run (default), writes the reviewable plan:
//   node scripts/backfill-locations.js --tenant <id> [--plan-out <file>] [--contact <email-or-url>]
// Apply exactly that plan (no geocoding):
//   node scripts/backfill-locations.js --tenant <id> --apply --plan <file> --log <new file>
// Undo a run:
//   node scripts/backfill-locations.js --tenant <id> --revert <log file>
// Reads DB_URL from the environment.

const fs = require("fs");
const mongoose = require("mongoose");
const {
  planBackfill,
  revertEntriesFromLog,
  describeTarget,
  writeFilter,
  serializePlan,
  parsePlan,
} = require("./lib/location-backfill");

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const MIN_INTERVAL_MS = 1100;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 4;
const RETRY_PAUSE_MS = 5000;

function parseArgs(argv) {
  const args = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apply") args.apply = true;
    else if (argv[i] === "--tenant") args.tenant = argv[++i];
    else if (argv[i] === "--log") args.log = argv[++i];
    else if (argv[i] === "--revert") args.revert = argv[++i];
    else if (argv[i] === "--plan") args.plan = argv[++i];
    else if (argv[i] === "--plan-out") args.planOut = argv[++i];
    else if (argv[i] === "--contact") args.contact = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeGeocode(contact) {
  const userAgent = contact
    ? `praktikumsboerse-backfill (${contact})`
    : "praktikumsboerse-backfill";
  let last = 0;
  return async ({ street, postalCode, city }) => {
    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const url = new URL(NOMINATIM);
    url.search = new URLSearchParams({
      format: "jsonv2",
      addressdetails: "1",
      limit: "1",
      countrycodes: "de",
      street,
      postalcode: postalCode,
      city,
    }).toString();
    // A cold query can hang on the public instance; retry a hung or failed
    // request a few times before giving up (still one request at a time).
    let res;
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      try {
        res = await fetch(url, {
          headers: { "User-Agent": userAgent },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        break;
      } catch (err) {
        const what = `${err.name}${err.cause && err.cause.code ? `, ${err.cause.code}` : ""} after ${Date.now() - started} ms`;
        if (attempt >= MAX_ATTEMPTS) {
          throw new Error(
            `Nominatim request failed (${what}, attempt ${attempt} of ${MAX_ATTEMPTS}) for "${street}, ${postalCode} ${city}", stopping`,
          );
        }
        console.error(
          `Nominatim request failed (${what}) for "${street}, ${postalCode} ${city}", retrying (attempt ${attempt} of ${MAX_ATTEMPTS})`,
        );
        await sleep(RETRY_PAUSE_MS);
        last = Date.now();
      }
    }
    if (res.status === 403 || res.status === 429) {
      throw new Error(
        `Nominatim refused the request (HTTP ${res.status}), stopping`,
      );
    }
    if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
    const hits = await res.json();
    if (!Array.isArray(hits) || hits.length === 0) return null;
    return {
      lat: Number(hits[0].lat),
      lng: Number(hits[0].lon),
      displayName: hits[0].display_name || "",
      postcode: hits[0].address && hits[0].address.postcode,
    };
  };
}

// Same conditions under which planBackfill asks the geocoder.
const filled = (v) => typeof v === "string" && v.trim() !== "";
const needsGeocoding = (e) =>
  !(
    e.location &&
    Array.isArray(e.location.coordinates) &&
    e.location.coordinates.length === 2
  ) &&
  filled(e.street) &&
  filled(e.postalCode) &&
  filled(e.city);

// One progress line per address on stderr, so stdout stays the plan.
function withProgress(geocode, total) {
  let done = 0;
  console.error(
    `Geocoding ${total} address(es), about ${Math.ceil((total * MIN_INTERVAL_MS) / 1000)} s`,
  );
  return async (address) => {
    const started = Date.now();
    const hit = await geocode(address);
    done++;
    const width = 20;
    const full = total ? Math.round((done / total) * width) : width;
    console.error(
      `[${"#".repeat(full)}${".".repeat(width - full)}] ${done}/${total} ${address.street}, ${address.postalCode} ${address.city}: ${hit ? "hit" : "no hit"} (${Date.now() - started} ms)`,
    );
    return hit;
  };
}

async function revert(db, tenantId, file) {
  // Parses and validates the whole log before the first write.
  const entries = revertEntriesFromLog(
    fs.readFileSync(file, "utf8").split("\n"),
  );
  const reverted = [];
  const skipped = [];
  for (const entry of entries) {
    const res = await db.collection(entry.collection).updateOne(
      {
        tenantId,
        id: entry.id,
        "location.type": entry.new.type,
        "location.coordinates": entry.new.coordinates,
      },
      { $set: { location: null } },
    );
    (res.modifiedCount === 1 ? reverted : skipped).push(
      `${entry.collection}:${entry.id}`,
    );
  }
  console.log(
    `Revert: ${reverted.length} reset, ${skipped.length} skipped (value changed or missing)`,
  );
  console.log(`Reset ids: ${reverted.join(", ") || "-"}`);
  console.log(`Skipped ids: ${skipped.join(", ") || "-"}`);
}

const addr = (a) => `${a.street}, ${a.postalCode} ${a.city}`;

function printPlan(plan) {
  const count = (list, c) => list.filter((x) => x.collection === c).length;
  for (const c of ["companies", "company_branches", "offers"]) {
    console.log(
      `  ${c}: ${count(plan.updates, c)} update(s), ${count(plan.misses, c)} miss(es)`,
    );
  }
  console.log(`  divergences: ${plan.divergences.length}`);
  for (const u of plan.updates) {
    const what =
      u.collection === "offers"
        ? `"${u.name}" (inherits from ${u.sourceCollection} "${u.sourceName}")`
        : `"${u.name}"`;
    const hit = u.displayName
      ? `; hit: ${u.displayName}${u.postcodeVerified === false ? " [postcode unverified / PLZ ungeprüft]" : ""}`
      : "";
    console.log(
      `  ${u.collection} ${u.id} ${what}: ${addr(u.address)}${hit} -> [${u.location.coordinates.join(", ")}]`,
    );
  }
  for (const m of plan.misses) {
    const where = m.address ? ` ${addr(m.address)}` : "";
    const hit = m.displayName ? `; hit: ${m.displayName}` : "";
    console.log(
      `  MISS ${m.collection} ${m.id} "${m.name}":${where} ${m.reason}${hit}`,
    );
  }
  for (const d of plan.divergences) {
    console.log(
      `  DIVERGENCE offer ${d.offerId} "${d.title}" ${d.field}: "${d.offerValue}" vs "${d.sourceValue}" (source "${d.sourceName}", ${addr(d.address)})`,
    );
  }
}

const nonEmptyFile = (f) => fs.existsSync(f) && fs.statSync(f).size > 0;

async function applyPlan(db, tenant, plan, logFd) {
  const order = { companies: 0, company_branches: 1, offers: 2 };
  const ordered = [...plan.updates].sort(
    (x, y) => order[x.collection] - order[y.collection],
  );
  const failedSources = new Set();
  const skippedOffers = [];
  let written = 0;
  for (const u of ordered) {
    if (
      u.collection === "offers" &&
      failedSources.has(`${u.sourceCollection}:${u.sourceId}`)
    ) {
      skippedOffers.push(u.id);
      continue;
    }
    // Intent line first (fsynced), so a crash can never leave an unlogged write.
    fs.writeSync(
      logFd,
      JSON.stringify({
        collection: u.collection,
        id: u.id,
        old: null,
        new: u.location,
      }) + "\n",
    );
    fs.fsyncSync(logFd);
    const res = await db
      .collection(u.collection)
      .updateOne(writeFilter(tenant, u), { $set: { location: u.location } });
    if (res.modifiedCount === 1) written++;
    else {
      failedSources.add(`${u.collection}:${u.id}`);
      // Marks the intent line as not applied so --revert never touches it.
      fs.writeSync(
        logFd,
        JSON.stringify({
          collection: u.collection,
          id: u.id,
          status: "not-applied",
        }) + "\n",
      );
      fs.fsyncSync(logFd);
    }
  }
  console.log(
    `Applied: ${written} of ${plan.updates.length} update(s) written`,
  );
  if (skippedOffers.length) {
    console.log(
      `Offers skipped because their source was not written (${skippedOffers.length}): ${skippedOffers.join(", ")}`,
    );
  }
  if (failedSources.size) {
    console.log(
      `Sources whose write changed nothing (changed since planning, or no longer null) (${failedSources.size}): ${[...failedSources].join(", ")}`,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tenant) throw new Error("--tenant <id> is required");
  if (!process.env.DB_URL) throw new Error("DB_URL is not set");
  if (args.apply && args.revert)
    throw new Error("--apply and --revert cannot be combined");
  if (args.apply && !args.plan)
    throw new Error(
      "--apply requires --plan <file> (create it with a dry run and --plan-out)",
    );
  if (args.apply && !args.log) throw new Error("--apply requires --log <file>");
  if (args.apply && args.planOut)
    throw new Error("--plan-out belongs to the dry run, not to --apply");
  if (!args.apply && args.plan)
    throw new Error("--plan is only used with --apply");
  if (args.planOut && nonEmptyFile(args.planOut)) {
    throw new Error("--plan-out file already exists, choose a new file");
  }
  if (args.apply && nonEmptyFile(args.log)) {
    throw new Error("--log file already exists, choose a new file per run");
  }
  // Opened before anything is geocoded, so an unwritable path fails early.
  const planOutFd = args.planOut ? fs.openSync(args.planOut, "a") : null;
  const mode = args.revert ? "REVERT" : args.apply ? "APPLY" : "DRY RUN";
  const target = describeTarget(process.env.DB_URL);
  console.log(`Target: ${target}, tenant: ${args.tenant}, mode: ${mode}`);

  // Validate the plan before connecting; open the log so a bad path fails before any write.
  let approved = null;
  if (args.apply) {
    approved = parsePlan(fs.readFileSync(args.plan, "utf8"), args.tenant);
    if (approved.target !== target) {
      throw new Error(
        `Plan was made for ${approved.target}, but DB_URL points to ${target}`,
      );
    }
    console.log(
      `Plan from ${approved.createdAt}: ${approved.updates.length} update(s)`,
    );
  }
  const logFd = args.apply ? fs.openSync(args.log, "a") : null;
  await mongoose.connect(process.env.DB_URL);
  const db = mongoose.connection.db;
  try {
    if (args.revert) return await revert(db, args.tenant, args.revert);
    if (args.apply) return await applyPlan(db, args.tenant, approved, logFd);

    const load = (name) =>
      db.collection(name).find({ tenantId: args.tenant }).toArray();
    const [companies, branches, offers] = await Promise.all([
      load("companies"),
      load("company_branches"),
      load("offers"),
    ]);
    const plan = await planBackfill({
      companies,
      branches,
      offers,
      geocode: withProgress(
        makeGeocode(args.contact),
        [...companies, ...branches].filter(needsGeocoding).length,
      ),
    });
    printPlan(plan);
    if (args.planOut) {
      fs.writeSync(
        planOutFd,
        serializePlan({
          tenant: args.tenant,
          target,
          createdAt: new Date().toISOString(),
          plan,
        }),
      );
      fs.fsyncSync(planOutFd);
      console.log(`Plan written to ${args.planOut}`);
    }
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
    if (planOutFd !== null) fs.closeSync(planOutFd);
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
