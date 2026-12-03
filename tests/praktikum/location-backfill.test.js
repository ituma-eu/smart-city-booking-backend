const { expect } = require("chai");
const {
  planBackfill,
  inRegion,
  revertEntriesFromLog,
  describeTarget,
} = require("../../scripts/lib/location-backfill");

const point = (lng, lat) => ({ type: "Point", coordinates: [lng, lat] });

const company = (over = {}) => ({
  id: "c1",
  name: "Firma",
  street: "Hafenstr. 1",
  postalCode: "24103",
  city: "Kiel",
  districtId: "d-kiel",
  location: null,
  ...over,
});
const branch = (over = {}) => ({
  id: "b1",
  companyId: "c1",
  name: "Zweig",
  street: "Dorfstr. 2",
  postalCode: "24306",
  city: "Plön",
  districtId: "d-ploen",
  location: null,
  ...over,
});
const branchOffer = (over = {}) =>
  offer({
    branchId: "b1",
    city: "Plön",
    postalCode: "24306",
    districtId: "d-ploen",
    ...over,
  });
const offer = (over = {}) => ({
  id: "o1",
  companyId: "c1",
  branchId: "",
  city: "Kiel",
  postalCode: "24103",
  districtId: "d-kiel",
  location: null,
  ...over,
});

describe("location backfill", () => {
  let calls;
  const geocode = async ({ street }) => {
    calls.push(street);
    return { lat: 54.3, lng: 10.1 };
  };
  beforeEach(() => {
    calls = [];
  });

  it("geocodes companies and branches without coordinates and nothing else", async () => {
    const companies = [
      company(),
      company({ id: "c2", street: "Andere 3", location: point(10, 54) }),
    ];
    const branches = [branch(), branch({ id: "b2", location: point(10, 54) })];
    const plan = await planBackfill({
      companies,
      branches,
      offers: [],
      geocode,
    });
    expect(plan.updates.map((u) => [u.collection, u.id])).to.deep.equal([
      ["companies", "c1"],
      ["company_branches", "b1"],
    ]);
    expect(calls).to.deep.equal(["Hafenstr. 1", "Dorfstr. 2"]);
    expect(plan.updates[0].location).to.deep.equal(point(10.1, 54.3));
  });

  it("gives an offer without coordinates the position of its branch, else of its head office", async () => {
    const plan = await planBackfill({
      companies: [company({ location: point(10, 54) })],
      branches: [branch({ location: point(10.5, 54.5) })],
      offers: [offer({ id: "o1" }), branchOffer({ id: "o2" })],
      geocode,
    });
    const byId = Object.fromEntries(plan.updates.map((u) => [u.id, u]));
    expect(byId.o1.location).to.deep.equal(point(10, 54));
    expect(byId.o2.location).to.deep.equal(point(10.5, 54.5));
    expect(byId.o1.collection).to.equal("offers");
  });

  it("uses a freshly geocoded position for the offers of the same company", async () => {
    const plan = await planBackfill({
      companies: [company()],
      branches: [],
      offers: [offer()],
      geocode,
    });
    const o = plan.updates.find((u) => u.id === "o1");
    expect(o.location).to.deep.equal(point(10.1, 54.3));
    expect(calls).to.have.length(1);
  });

  it("never returns an update for an offer that already has coordinates", async () => {
    const plan = await planBackfill({
      companies: [company()],
      branches: [],
      offers: [offer({ location: point(9, 54) })],
      geocode,
    });
    expect(plan.updates.some((u) => u.collection === "offers")).to.equal(false);
  });

  it("reports a hit outside the region as a miss", async () => {
    const plan = await planBackfill({
      companies: [company()],
      branches: [],
      offers: [offer()],
      geocode: async () => ({ lat: 48.1, lng: 11.5 }),
    });
    expect(plan.updates).to.deep.equal([]);
    expect(plan.misses[0]).to.include({
      collection: "companies",
      id: "c1",
      reason: "outside-region",
    });
  });

  it("reports no-hit and no-address misses", async () => {
    const plan = await planBackfill({
      companies: [company(), company({ id: "c2", street: "" })],
      branches: [],
      offers: [],
      geocode: async () => null,
    });
    expect(plan.misses.map((m) => [m.id, m.reason])).to.deep.equal([
      ["c1", "no-hit"],
      ["c2", "no-address"],
    ]);
  });

  it("reports differing city, postal code or district as divergence without an update", async () => {
    const plan = await planBackfill({
      companies: [company({ location: point(10, 54) })],
      branches: [],
      offers: [
        offer({ city: "Plön", postalCode: "24306", districtId: "d-other" }),
      ],
      geocode,
    });
    expect(plan.divergences.map((d) => d.field)).to.have.members([
      "city",
      "postalCode",
      "districtId",
    ]);
    expect(plan.divergences[0]).to.include({ offerId: "o1" });
    expect(plan.updates).to.deep.equal([]);
  });

  it("gives a branch offer no position when its branch has none and does not fall back to the head office", async () => {
    const plan = await planBackfill({
      companies: [company({ location: point(10, 54) })],
      branches: [branch()],
      offers: [offer({ branchId: "b1" })],
      geocode: async () => null,
    });
    expect(plan.updates).to.deep.equal([]);
    expect(
      plan.misses.find((m) => m.collection === "offers"),
    ).to.include({ id: "o1", reason: "no-source" });
  });

  it("treats a branch of another company as no-source", async () => {
    const plan = await planBackfill({
      companies: [company({ location: point(10, 54) })],
      branches: [branch({ companyId: "other", location: point(10.5, 54.5) })],
      offers: [offer({ branchId: "b1" })],
      geocode,
    });
    expect(plan.updates).to.deep.equal([]);
    expect(plan.misses[0]).to.include({ id: "o1", reason: "no-source" });
  });

  it("is idempotent: planning on the result of a previous plan yields no updates", async () => {
    const input = {
      companies: [company()],
      branches: [branch()],
      offers: [offer(), branchOffer({ id: "o2" })],
    };
    const first = await planBackfill({ ...input, geocode });
    const apply = (list, collection) =>
      list.map((x) => {
        const u = first.updates.find(
          (y) => y.collection === collection && y.id === x.id,
        );
        return u ? { ...x, location: u.location } : x;
      });
    const second = await planBackfill({
      companies: apply(input.companies, "companies"),
      branches: apply(input.branches, "company_branches"),
      offers: apply(input.offers, "offers"),
      geocode,
    });
    expect(first.updates).to.have.length(4);
    expect(second.updates).to.deep.equal([]);
  });

  it("inRegion checks the bounding box", () => {
    expect(inRegion(54.3, 10.1)).to.equal(true);
    expect(inRegion(48.1, 11.5)).to.equal(false);
    expect(inRegion(53.3, 7.8)).to.equal(true);
    expect(inRegion(55.11, 10)).to.equal(false);
  });

  describe("revertEntriesFromLog", () => {
    const line = (o) => JSON.stringify(o);
    const applied = { collection: "offers", id: "o1", old: null, new: point(10, 54) };

    it("returns applied entries", () => {
      expect(revertEntriesFromLog([line(applied), ""])).to.deep.equal([applied]);
    });
    it("skips entries marked not-applied", () => {
      const out = revertEntriesFromLog([
        line(applied),
        line({ collection: "offers", id: "o1", status: "not-applied" }),
        line({ ...applied, id: "o2" }),
      ]);
      expect(out.map((e) => e.id)).to.deep.equal(["o2"]);
    });
    it("throws on unknown collection", () => {
      expect(() => revertEntriesFromLog([line({ ...applied, collection: "users" })])).to.throw();
    });
    it("throws when new is not a valid Point", () => {
      expect(() => revertEntriesFromLog([line({ ...applied, new: null })])).to.throw();
      expect(() => revertEntriesFromLog([line({ ...applied, new: { type: "Point", coordinates: [1] } })])).to.throw();
      expect(() => revertEntriesFromLog([line({ ...applied, new: { type: "Point", coordinates: ["1", "2"] } })])).to.throw();
      expect(() => revertEntriesFromLog([line({ ...applied, new: { type: "Line", coordinates: [1, 2] } })])).to.throw();
    });
    it("throws on malformed JSON", () => {
      expect(() => revertEntriesFromLog(["{nope"])).to.throw();
    });
  });

  describe("describeTarget", () => {
    it("handles a single host", () => {
      expect(describeTarget("mongodb://127.0.0.1:27018/booking-manager")).to.equal("127.0.0.1:27018/booking-manager");
    });
    it("handles mongodb+srv", () => {
      expect(describeTarget("mongodb+srv://u:p@cluster0.example.net/db?retryWrites=true")).to.equal("cluster0.example.net/db");
    });
    it("handles multiple hosts and drops the query", () => {
      expect(describeTarget("mongodb://u:p@h1:27017,h2:27017/db?replicaSet=rs0")).to.equal("h1:27017,h2:27017/db");
    });
    it("never prints credentials, even with @ in the password", () => {
      const out = describeTarget("mongodb://user:pa@ss@host:27017/db");
      expect(out).to.equal("host:27017/db");
    });
    it("never leaks password fragments after a raw ? in the password", () => {
      expect(describeTarget("mongodb://user:p?ss@host/db")).to.equal("host/db");
      expect(describeTarget("mongodb://user:secret?x@h1,h2/db")).to.equal("h1,h2/db");
    });
    it("handles no credentials", () => {
      expect(describeTarget("mongodb://host/db")).to.equal("host/db");
    });
    it("returns a placeholder for garbage without echoing it", () => {
      expect(describeTarget("secret:pw@@nonsense")).to.equal("(unparseable DB_URL)");
      expect(describeTarget(undefined)).to.equal("(unparseable DB_URL)");
      expect(describeTarget("mongodb://user:pw@/ db")).to.equal("(unparseable DB_URL)");
    });
  });
});
