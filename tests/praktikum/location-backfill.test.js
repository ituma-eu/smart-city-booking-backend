const { expect } = require("chai");
const {
  planBackfill,
  inRegion,
  revertEntriesFromLog,
  describeTarget,
  writeFilter,
  serializePlan,
  parsePlan,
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
    expect(plan.misses.find((m) => m.collection === "offers")).to.include({
      id: "o1",
      reason: "no-source",
    });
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
    const applied = {
      collection: "offers",
      id: "o1",
      old: null,
      new: point(10, 54),
    };

    it("returns applied entries", () => {
      expect(revertEntriesFromLog([line(applied), ""])).to.deep.equal([
        applied,
      ]);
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
      expect(() =>
        revertEntriesFromLog([line({ ...applied, collection: "users" })]),
      ).to.throw();
    });
    it("throws when new is not a valid Point", () => {
      expect(() =>
        revertEntriesFromLog([line({ ...applied, new: null })]),
      ).to.throw();
      expect(() =>
        revertEntriesFromLog([
          line({ ...applied, new: { type: "Point", coordinates: [1] } }),
        ]),
      ).to.throw();
      expect(() =>
        revertEntriesFromLog([
          line({ ...applied, new: { type: "Point", coordinates: ["1", "2"] } }),
        ]),
      ).to.throw();
      expect(() =>
        revertEntriesFromLog([
          line({ ...applied, new: { type: "Line", coordinates: [1, 2] } }),
        ]),
      ).to.throw();
    });
    it("throws on malformed JSON", () => {
      expect(() => revertEntriesFromLog(["{nope"])).to.throw();
    });
  });

  describe("describeTarget", () => {
    it("handles a single host", () => {
      expect(
        describeTarget("mongodb://127.0.0.1:27018/booking-manager"),
      ).to.equal("127.0.0.1:27018/booking-manager");
    });
    it("handles mongodb+srv", () => {
      expect(
        describeTarget(
          "mongodb+srv://u:p@cluster0.example.net/db?retryWrites=true",
        ),
      ).to.equal("cluster0.example.net/db");
    });
    it("handles multiple hosts and drops the query", () => {
      expect(
        describeTarget("mongodb://u:p@h1:27017,h2:27017/db?replicaSet=rs0"),
      ).to.equal("h1:27017,h2:27017/db");
    });
    it("never prints credentials, even with @ in the password", () => {
      const out = describeTarget("mongodb://user:pa@ss@host:27017/db");
      expect(out).to.equal("host:27017/db");
    });
    it("never leaks password fragments after a raw ? in the password", () => {
      expect(describeTarget("mongodb://user:p?ss@host/db")).to.equal("host/db");
      expect(describeTarget("mongodb://user:secret?x@h1,h2/db")).to.equal(
        "h1,h2/db",
      );
    });
    it("handles no credentials", () => {
      expect(describeTarget("mongodb://host/db")).to.equal("host/db");
    });
    it("returns a placeholder for garbage without echoing it", () => {
      expect(describeTarget("secret:pw@@nonsense")).to.equal(
        "(unparseable DB_URL)",
      );
      expect(describeTarget(undefined)).to.equal("(unparseable DB_URL)");
      expect(describeTarget("mongodb://user:pw@/ db")).to.equal(
        "(unparseable DB_URL)",
      );
    });
  });

  describe("postcode check", () => {
    it("reports a hit with a different postcode as postcode-mismatch", async () => {
      const plan = await planBackfill({
        companies: [company()],
        branches: [],
        offers: [],
        geocode: async () => ({
          lat: 54.3,
          lng: 10.1,
          displayName: "Elsewhere",
          postcode: "24999",
        }),
      });
      expect(plan.updates).to.deep.equal([]);
      expect(plan.misses[0]).to.include({
        id: "c1",
        reason: "postcode-mismatch",
        displayName: "Elsewhere",
      });
      expect(plan.misses[0].address.street).to.equal("Hafenstr. 1");
    });
    it("accepts a hit with the same postcode and keeps the display name", async () => {
      const plan = await planBackfill({
        companies: [company()],
        branches: [],
        offers: [],
        geocode: async () => ({
          lat: 54.3,
          lng: 10.1,
          displayName: "Hafenstr. 1, Kiel",
          postcode: "24103",
        }),
      });
      expect(plan.updates[0].displayName).to.equal("Hafenstr. 1, Kiel");
    });
  });

  describe("planned-from values and write filter", () => {
    it("carries the values the plan was computed from and guards the write with them", async () => {
      const plan = await planBackfill({
        companies: [company()],
        branches: [branch()],
        offers: [offer(), branchOffer({ id: "o2" })],
        geocode,
      });
      const byId = Object.fromEntries(plan.updates.map((u) => [u.id, u]));
      expect(writeFilter("t", byId.c1)).to.deep.equal({
        tenantId: "t",
        id: "c1",
        location: null,
        street: "Hafenstr. 1",
        postalCode: "24103",
        city: "Kiel",
      });
      expect(writeFilter("t", byId.o1)).to.deep.equal({
        tenantId: "t",
        id: "o1",
        location: null,
        companyId: "c1",
        branchId: { $in: ["", null] },
        city: "Kiel",
        postalCode: "24103",
        districtId: "d-kiel",
      });
      expect(writeFilter("t", byId.o2).branchId).to.equal("b1");
    });
    it("treats a missing branchId as head office", async () => {
      const o = offer();
      delete o.branchId;
      const plan = await planBackfill({
        companies: [company({ location: point(10, 54) })],
        branches: [],
        offers: [o],
        geocode,
      });
      expect(plan.updates[0].plannedFrom.branchId).to.equal("");
    });
  });

  describe("plan file", () => {
    const make = async () => {
      const plan = await planBackfill({
        companies: [company()],
        branches: [],
        offers: [offer()],
        geocode,
      });
      return serializePlan({
        tenant: "t",
        target: "h/db",
        createdAt: "2026-12-03T00:00:00Z",
        plan,
      });
    };
    it("round-trips", async () => {
      const text = await make();
      const parsed = parsePlan(text, "t");
      expect(parsed.updates).to.have.length(2);
      expect(parsed.target).to.equal("h/db");
      expect(writeFilter("t", parsed.updates[1]).branchId).to.deep.equal({
        $in: ["", null],
      });
    });
    it("rejects a tenant mismatch", async () => {
      const text = await make();
      expect(() => parsePlan(text, "other")).to.throw(/tenant/);
    });
    it("rejects invalid files", async () => {
      const text = await make();
      expect(() => parsePlan("{nope", "t")).to.throw();
      expect(() => parsePlan("{}", "t")).to.throw();
      const bad = JSON.parse(text);
      bad.updates[0].collection = "users";
      expect(() => parsePlan(JSON.stringify(bad), "t")).to.throw();
      const bad2 = JSON.parse(text);
      bad2.updates[0].location = { type: "Point", coordinates: [1, 2] };
      expect(() => parsePlan(JSON.stringify(bad2), "t")).to.throw();
      const bad3 = JSON.parse(text);
      delete bad3.updates[0].plannedFrom;
      expect(() => parsePlan(JSON.stringify(bad3), "t")).to.throw();
    });

    describe("tampered plans", () => {
      const tamper = async (fn) => {
        const bad = JSON.parse(await make());
        fn(bad);
        return JSON.stringify(bad);
      };
      const check = async (fn) => {
        const text = await tamper(fn);
        expect(() => parsePlan(text, "t")).to.throw();
      };
      it("rejects unknown plannedFrom keys", async () => {
        await check((p) => (p.updates[0].plannedFrom.tenantId = "other"));
        await check((p) => (p.updates[0].plannedFrom.location = null));
        await check((p) => delete p.updates[0].plannedFrom.city);
      });
      it("rejects non-string plannedFrom values", async () => {
        await check((p) => (p.updates[0].plannedFrom.city = { $ne: null }));
        await check((p) => (p.updates[0].plannedFrom.city = 5));
      });
      it("rejects an unknown collection or source collection", async () => {
        await check((p) => (p.updates[0].collection = "users"));
        await check((p) => (p.updates[1].sourceCollection = "users"));
      });
      it("rejects a location outside the region", async () => {
        await check((p) => (p.updates[0].location = point(11.5, 48.1)));
      });
      it("rejects an offer position that differs from its source's", async () => {
        await check((p) => (p.updates[1].location = point(10.2, 54.4)));
        await check((p) => (p.updates[1].sourcePlanned = false));
        await check((p) => (p.updates[1].sourceId = "c2"));
      });
      it("accepts an offer inheriting from an already positioned source", async () => {
        const plan = await planBackfill({
          companies: [company({ location: point(10, 54) })],
          branches: [],
          offers: [offer()],
          geocode,
        });
        const text = serializePlan({
          tenant: "t",
          target: "h/db",
          createdAt: "x",
          plan,
        });
        expect(parsePlan(text, "t").updates[0].sourcePlanned).to.equal(false);
      });
      it("writeFilter never lets plannedFrom override the fixed keys", () => {
        const f = writeFilter("t", {
          collection: "companies",
          id: "c1",
          plannedFrom: { tenantId: "other", id: "x", location: { $ne: null } },
        });
        expect(f.tenantId).to.equal("t");
        expect(f.id).to.equal("c1");
        expect(f.location).to.equal(null);
      });
    });
  });
});
