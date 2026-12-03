#!/usr/bin/env node
// One-off: fills in missing map coordinates (location) of companies, branches
// and offers from their existing street addresses. Never overwrites a value:
// writes are guarded by `location: null`.
//
// node scripts/backfill-locations.js --tenant <id> [--apply] [--log <file>] [--revert <file>]
// Reads DB_URL from the environment. Dry run unless --apply is given.

const fs = require("fs");
const mongoose = require("mongoose");
const { planBackfill, revertEntriesFromLog, describeTarget } = require("./lib/location-backfill");

const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const USER_AGENT = "praktikumsboerse-backfill";
const MIN_INTERVAL_MS = 1100;

function parseArgs(argv) {
  const args = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--apply") args.apply = true;
    else if (argv[i] === "--tenant") args.tenant = argv[++i];
    else if (argv[i] === "--log") args.log = argv[++i];
    else if (argv[i] === "--revert") args.revert = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeGeocode() {
  let last = 0;
  return async ({ street, postalCode, city }) => {
    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    const url = new URL(NOMINATIM);
    url.search = new URLSearchParams({
      format: "jsonv2",
      limit: "1",
      countrycodes: "de",
      street,
      postalcode: postalCode,
      city,
    }).toString();
    let res;
    try {
      res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new Error(`Nominatim request failed (${err.name}), stopping`);
    }
    if (res.status === 403 || res.status === 429) {
      throw new Error(`Nominatim refused the request (HTTP ${res.status}), stopping`);
    }
    if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
    const hits = await res.json();
    if (!Array.isArray(hits) || hits.length === 0) return null;
    return { lat: Number(hits[0].lat), lng: Number(hits[0].lon) };
  };
}

async function revert(db, tenantId, file) {
  // Parses and validates the whole log before the first write.
  const entries = revertEntriesFromLog(fs.readFileSync(file, "utf8").split("\n"));
  let reverted = 0;
  let skipped = 0;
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
    if (res.modifiedCount === 1) reverted++;
    else skipped++;
  }
  console.log(`Revert: ${reverted} reset, ${skipped} skipped (value changed or missing)`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tenant) throw new Error("--tenant <id> is required");
  if (!process.env.DB_URL) throw new Error("DB_URL is not set");

  if (args.apply && args.revert) throw new Error("--apply and --revert cannot be combined");
  if (args.apply && !args.log) throw new Error("--apply requires --log <file>");
  const mode = args.revert ? "REVERT" : args.apply ? "APPLY" : "DRY RUN";
  console.log(`Target: ${describeTarget(process.env.DB_URL)}, tenant: ${args.tenant}, mode: ${mode}`);

  // Open the log before connecting so a bad path fails before anything is written.
  if (args.apply && fs.existsSync(args.log) && fs.statSync(args.log).size > 0) {
    throw new Error("--log file already exists, choose a new file per run");
  }
  const logFd = args.apply ? fs.openSync(args.log, "a") : null;
  await mongoose.connect(process.env.DB_URL);
  const db = mongoose.connection.db;
  try {
    if (args.revert) return await revert(db, args.tenant, args.revert);

    const load = (name) => db.collection(name).find({ tenantId: args.tenant }).toArray();
    const [companies, branches, offers] = await Promise.all([
      load("companies"),
      load("company_branches"),
      load("offers"),
    ]);
    const plan = await planBackfill({ companies, branches, offers, geocode: makeGeocode() });

    const count = (list, c) => list.filter((x) => x.collection === c).length;
    console.log(`Mode: ${args.apply ? "APPLY" : "dry run"}, tenant ${args.tenant}`);
    for (const c of ["companies", "company_branches", "offers"]) {
      console.log(`  ${c}: ${count(plan.updates, c)} update(s), ${count(plan.misses, c)} miss(es)`);
    }
    console.log(`  divergences: ${plan.divergences.length}`);
    for (const u of plan.updates) {
      console.log(`  ${u.collection} ${u.id} -> [${u.location.coordinates.join(", ")}]`);
    }
    for (const m of plan.misses) console.log(`  MISS ${m.collection} ${m.id} "${m.name}": ${m.reason}`);
    for (const d of plan.divergences) {
      console.log(`  DIVERGENCE offer ${d.offerId} ${d.field}: "${d.offerValue}" vs "${d.sourceValue}"`);
    }

    if (!args.apply) return;
    const order = { companies: 0, company_branches: 1, offers: 2 };
    const ordered = [...plan.updates].sort((x, y) => order[x.collection] - order[y.collection]);
    const failedSources = new Set();
    const skippedOffers = [];
    let written = 0;
    for (const u of ordered) {
      if (u.collection === "offers" && failedSources.has(`${u.sourceCollection}:${u.sourceId}`)) {
        skippedOffers.push(u.id);
        continue;
      }
      // Intent line first (fsynced), so a crash can never leave an unlogged write.
      fs.writeSync(logFd, JSON.stringify({ collection: u.collection, id: u.id, old: null, new: u.location }) + "\n");
      fs.fsyncSync(logFd);
      const res = await db
        .collection(u.collection)
        .updateOne({ tenantId: args.tenant, id: u.id, location: null }, { $set: { location: u.location } });
      if (res.modifiedCount === 1) written++;
      else {
        failedSources.add(`${u.collection}:${u.id}`);
        // Marks the intent line as not applied so --revert never touches it.
        fs.writeSync(logFd, JSON.stringify({ collection: u.collection, id: u.id, status: "not-applied" }) + "\n");
        fs.fsyncSync(logFd);
      }
    }
    console.log(`Applied: ${written} of ${plan.updates.length} update(s) written`);
    if (skippedOffers.length) {
      console.log(`Offers skipped because their source was not written (${skippedOffers.length}): ${skippedOffers.join(", ")}`);
    }
    if (failedSources.size) {
      console.log(`Sources whose write changed nothing (location no longer null) (${failedSources.size}): ${[...failedSources].join(", ")}`);
    }
  } finally {
    if (logFd !== null) fs.closeSync(logFd);
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
