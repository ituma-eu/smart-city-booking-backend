const mock = require("mock-require");
const { expect } = require("chai");
const sinon = require("sinon");

describe("OfferService", () => {
  let sandbox;
  let OfferManager;
  let OfferMediaManager;
  let OfferBookmarkManager;
  let CompanyManager;
  let CompanyBranchManager;
  let TaxonomyTermManager;
  let PlatformSettingsService;
  let ApplicationServiceMock;
  let ApplicationManagerMock;
  let OfferService;

  const branch = () => ({
    id: "b1",
    companyId: "c1",
    city: "Kiel",
    postalCode: "24103",
    districtId: "district-kiel",
    location: { type: "Point", coordinates: [10.13, 54.32] },
  });

  const basePayload = (overrides = {}) => ({
    title: "Fachinformatiker (m/w/d)",
    branchId: "b1",
    industryId: "industry-it",
    internshipTypeId: "internship_type-schulpraktikum",
    contactChannels: ["Per E-Mail"],
    ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    OfferManager = {
      getOffer: sandbox.stub().resolves(null),
      getOffersByCompany: sandbox.stub().resolves([]),
      storeOffer: sandbox.stub().callsFake(async (o) => o),
      removeOffer: sandbox.stub().resolves(),
      incrementViews: sandbox.stub().resolves(),
      searchOnline: sandbox.stub().resolves([]),
      listForModeration: sandbox.stub().resolves([]),
    };
    OfferMediaManager = {
      removeByOffer: sandbox.stub().resolves(),
      getMediaByOffer: sandbox.stub().resolves([]),
      getMedia: sandbox.stub().resolves(null),
      storeMedia: sandbox.stub().callsFake(async (m) => m),
      removeMedia: sandbox.stub().resolves(),
    };
    OfferBookmarkManager = {
      removeByOffer: sandbox.stub().resolves(),
    };
    CompanyManager = {
      getCompany: sandbox.stub().resolves({
        id: "c1",
        status: "verified",
        city: "Kiel",
        postalCode: "24103",
        districtId: "district-kiel",
        location: { type: "Point", coordinates: [9.99, 54.07] },
      }),
      getBlockedCompanyIds: sandbox.stub().resolves([]),
    };
    CompanyBranchManager = { getBranch: sandbox.stub().resolves(branch()) };
    TaxonomyTermManager = {
      getTerm: sandbox.stub().callsFake(async (t, id) => {
        if (!id) return null;
        if (id.startsWith("industry"))
          return { type: "industry", active: true };
        if (id.startsWith("internship_type"))
          return { type: "internship_type", active: true };
        return null;
      }),
    };
    PlatformSettingsService = {
      getSettings: sandbox.stub().resolves({ directPublishVerified: false }),
    };

    mock("../../src/commons/data-managers/offer-manager", OfferManager);
    mock(
      "../../src/commons/data-managers/offer-media-manager",
      OfferMediaManager,
    );
    mock(
      "../../src/commons/data-managers/offer-bookmark-manager",
      OfferBookmarkManager,
    );
    mock("../../src/commons/data-managers/company-manager", CompanyManager);
    mock(
      "../../src/commons/data-managers/company-branch-manager",
      CompanyBranchManager,
    );
    mock(
      "../../src/commons/data-managers/taxonomy-term-manager",
      TaxonomyTermManager,
    );
    mock(
      "../../src/commons/services/platform-settings-service",
      PlatformSettingsService,
    );
    ApplicationServiceMock = {
      deleteByOffer: sandbox.stub().resolves({ removed: 0 }),
    };
    mock(
      "../../src/commons/services/student/application-service",
      ApplicationServiceMock,
    );
    ApplicationManagerMock = {
      countByOffers: sandbox.stub().resolves({}),
    };
    mock(
      "../../src/commons/data-managers/application-manager",
      ApplicationManagerMock,
    );
    OfferService = mock.reRequire(
      "../../src/commons/services/company/offer-service",
    );
  });

  afterEach(() => {
    sandbox.restore();
    mock.stopAll();
  });

  const expectStatus = async (fn, status) => {
    let error;
    try {
      await fn();
    } catch (e) {
      error = e;
    }
    expect(error && error.status).to.equal(status);
  };

  describe("createOffer — validation", () => {
    it("rejects a missing title (400)", () =>
      expectStatus(
        () => OfferService.createOffer("kg", "c1", basePayload({ title: "" })),
        400,
      ));
    it("allows a missing branch and inherits the company address", async () => {
      const offer = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ branchId: "" }),
      );
      const stored = OfferManager.storeOffer.firstCall.args[0];
      expect(stored.branchId).to.equal("");
      expect(stored.city).to.equal("Kiel");
      expect(stored.districtId).to.equal("district-kiel");
      expect(stored.location).to.deep.equal({
        type: "Point",
        coordinates: [9.99, 54.07],
      });
      expect(offer).to.exist;
    });
    it("rejects a branch of another company (400)", async () => {
      CompanyBranchManager.getBranch.resolves({
        ...branch(),
        companyId: "other",
      });
      await expectStatus(
        () => OfferService.createOffer("kg", "c1", basePayload()),
        400,
      );
    });
    it("rejects a missing industry (400)", () =>
      expectStatus(
        () =>
          OfferService.createOffer("kg", "c1", basePayload({ industryId: "" })),
        400,
      ));
    it("createOffer rejects a payload without internship type", async () => {
      let error;
      try {
        await OfferService.createOffer(
          "kg",
          "c1",
          basePayload({ internshipTypeId: "" }),
        );
      } catch (e) {
        error = e;
      }
      expect(error).to.deep.include({
        message: "Internship type is required",
        status: 400,
      });
      expect(OfferManager.storeOffer.called).to.equal(false);
    });
    it("rejects when no contact channel is chosen (400)", () =>
      expectStatus(
        () =>
          OfferService.createOffer(
            "kg",
            "c1",
            basePayload({ contactChannels: [] }),
          ),
        400,
      ));
    it("requires an https link when the external channel is chosen (400)", () =>
      expectStatus(
        () =>
          OfferService.createOffer(
            "kg",
            "c1",
            basePayload({
              contactChannels: ["Externes Bewerbermanagementsystem"],
            }),
          ),
        400,
      ));
  });

  describe("createOffer — status + snapshot", () => {
    it("saves a draft as Entwurf and snapshots the branch location", async () => {
      const dto = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ status: "Entwurf" }),
      );
      expect(dto.status).to.equal("Entwurf");
      expect(dto.city).to.equal("Kiel");
      expect(dto.districtId).to.equal("district-kiel");
      expect(dto.lat).to.equal(54.32);
      expect(dto.lng).to.equal(10.13);
      expect(dto.publishedAt).to.equal(null);
    });

    it("submits as In Prüfung when direct-publish is OFF", async () => {
      const dto = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ status: "In Prüfung" }),
      );
      expect(dto.status).to.equal("In Prüfung");
      expect(dto.publishedAt).to.equal(null);
    });

    it("publishes directly when direct-publish is ON and the company is verified", async () => {
      PlatformSettingsService.getSettings.resolves({
        directPublishVerified: true,
      });
      const dto = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ status: "In Prüfung" }),
      );
      expect(dto.status).to.equal("Online");
      expect(dto.publishedAt).to.be.a("number");
    });

    it("does NOT publish directly when direct-publish is ON but the company is unverified", async () => {
      PlatformSettingsService.getSettings.resolves({
        directPublishVerified: true,
      });
      CompanyManager.getCompany.resolves({ id: "c1", status: "unverified" });
      const dto = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ status: "In Prüfung" }),
      );
      expect(dto.status).to.equal("In Prüfung");
    });

    it("never lets the client set Online directly", async () => {
      const dto = await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ status: "Online" }),
      );
      expect(dto.status).to.equal("Entwurf");
    });
  });

  describe("moderation", () => {
    it("approve: In Prüfung -> Online (sets publishedAt)", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "In Prüfung",
        publishedAt: null,
      });
      const dto = await OfferService.approveOffer("kg", "o1");
      expect(dto.status).to.equal("Online");
      expect(dto.publishedAt).to.be.a("number");
    });
    it("approve: only In Prüfung can be approved (409)", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Entwurf" });
      await expectStatus(() => OfferService.approveOffer("kg", "o1"), 409);
    });
    it("reject: requires a note (400)", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "In Prüfung" });
      await expectStatus(() => OfferService.rejectOffer("kg", "o1", "  "), 400);
    });
    it("reject: In Prüfung -> Entwurf with the note", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "In Prüfung" });
      const dto = await OfferService.rejectOffer("kg", "o1", "Mehr Details");
      expect(dto.status).to.equal("Entwurf");
      expect(dto.reviewNote).to.equal("Mehr Details");
    });
    it("deactivate: Online -> Archiv", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Online" });
      const dto = await OfferService.deactivateOffer("kg", "o1");
      expect(dto.status).to.equal("Archiv");
    });
    it("listForModeration: attaches applicationCount per offer (0 when none)", async () => {
      OfferManager.listForModeration.resolves([
        { id: "o1", companyId: "c1", status: "In Prüfung" },
        { id: "o2", companyId: "c1", status: "Online" },
      ]);
      ApplicationManagerMock.countByOffers.resolves({ o1: 3 });
      const list = await OfferService.listForModeration("kg", {});
      expect(ApplicationManagerMock.countByOffers.calledOnce).to.equal(true);
      expect(
        ApplicationManagerMock.countByOffers.firstCall.args[1],
      ).to.deep.equal(["o1", "o2"]);
      const byId = Object.fromEntries(
        list.map((o) => [o.id, o.applicationCount]),
      );
      expect(byId.o1).to.equal(3);
      expect(byId.o2).to.equal(0);
    });
    it("listForModeration paginated: returns { items, total } with counts", async () => {
      OfferManager.listForModeration.resolves({
        items: [{ id: "o1", companyId: "c1", status: "In Prüfung" }],
        total: 7,
      });
      ApplicationManagerMock.countByOffers.resolves({ o1: 2 });
      const res = await OfferService.listForModeration("kg", {
        limit: 10,
        offset: 0,
      });
      expect(res.total).to.equal(7);
      expect(res.items).to.have.length(1);
      expect(res.items[0].applicationCount).to.equal(2);
    });
    it("deactivate: only Online can be deactivated (409)", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Entwurf" });
      await expectStatus(() => OfferService.deactivateOffer("kg", "o1"), 409);
    });
    it("reactivate: Archiv -> Online", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Archiv" });
      const dto = await OfferService.reactivateOffer("kg", "o1");
      expect(dto.status).to.equal("Online");
    });
    it("reactivate: only Archiv can be reactivated (409)", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Online" });
      await expectStatus(() => OfferService.reactivateOffer("kg", "o1"), 409);
    });
    it("archive: Online -> Archiv (company-scoped)", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "Online",
      });
      const dto = await OfferService.archiveOffer("kg", "c1", "o1");
      expect(dto.status).to.equal("Archiv");
    });
    it("archive: 404 for another company's offer", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "other",
        status: "Online",
      });
      await expectStatus(
        () => OfferService.archiveOffer("kg", "c1", "o1"),
        404,
      );
    });
    it("archive: only Online can be archived (409)", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "Entwurf",
      });
      await expectStatus(
        () => OfferService.archiveOffer("kg", "c1", "o1"),
        409,
      );
    });
    it("reactivateCompanyOffer: Archiv -> Online (company-scoped)", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "Archiv",
      });
      const dto = await OfferService.reactivateCompanyOffer("kg", "c1", "o1");
      expect(dto.status).to.equal("Online");
    });
    it("reactivateCompanyOffer: 404 for another company's offer", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "other",
        status: "Archiv",
      });
      await expectStatus(
        () => OfferService.reactivateCompanyOffer("kg", "c1", "o1"),
        404,
      );
    });
    it("reactivateCompanyOffer: only Archiv can be reactivated (409)", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "Online",
      });
      await expectStatus(
        () => OfferService.reactivateCompanyOffer("kg", "c1", "o1"),
        409,
      );
    });
  });

  describe("additionalLocations", () => {
    const Offer = require("../../src/commons/entities/company/offer");
    const extra = {
      branchId: "b2",
      city: "Flensburg",
      postalCode: "24937",
      districtId: "district-flensburg",
      location: { type: "Point", coordinates: [9.43, 54.78] },
    };

    it("toOfferDto returns additionalLocations with lat/lng and an empty list for legacy offers", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        companyId: "c1",
        status: "Online",
        location: { type: "Point", coordinates: [10.13, 54.32] },
        additionalLocations: [
          extra,
          { ...extra, branchId: "b3", location: null },
        ],
      });
      const dto = await OfferService.getCompanyOffer("kg", "c1", "o1");
      expect(dto.additionalLocations).to.deep.equal([
        {
          branchId: "b2",
          city: "Flensburg",
          postalCode: "24937",
          districtId: "district-flensburg",
          lat: 54.78,
          lng: 9.43,
        },
        {
          branchId: "b3",
          city: "Flensburg",
          postalCode: "24937",
          districtId: "district-flensburg",
          lat: null,
          lng: null,
        },
      ]);

      OfferManager.getOffer.resolves({
        id: "o2",
        companyId: "c1",
        status: "Online",
        location: null,
      });
      const legacy = await OfferService.getCompanyOffer("kg", "c1", "o2");
      expect(legacy.additionalLocations).to.deep.equal([]);
      expect(legacy.lat).to.equal(null);
    });

    it("is part of the public and search DTOs", async () => {
      OfferManager.searchOnline.resolves([
        {
          id: "o1",
          status: "Online",
          location: null,
          additionalLocations: [extra],
        },
        { id: "o2", status: "Online", location: null },
      ]);
      const list = await OfferService.searchPublicOffers("kg", {});
      expect(list[0].additionalLocations).to.have.length(1);
      expect(list[1].additionalLocations).to.deep.equal([]);
    });

    it("Offer entity defaults additionalLocations to an empty array", () => {
      expect(
        new Offer({ id: "o1", tenantId: "t", companyId: "c" })
          .additionalLocations,
      ).to.deep.equal([]);
      const a = new Offer({}).additionalLocations;
      const b = new Offer({}).additionalLocations;
      expect(a).to.not.equal(b);
    });

    it("keeps additionalLocations through load -> status action -> store", async () => {
      OfferManager.getOffer.resolves(
        new Offer({
          id: "o1",
          tenantId: "kg",
          companyId: "c1",
          status: "In Prüfung",
          additionalLocations: [extra],
        }),
      );
      await OfferService.approveOffer("kg", "o1");
      const stored = OfferManager.storeOffer.firstCall.args[0];
      expect(stored.status).to.equal("Online");
      expect(stored.additionalLocations).to.deep.equal([extra]);
    });
  });

  describe("additional locations on save", () => {
    const b2 = () => ({
      id: "b2",
      companyId: "c1",
      city: "Lübeck",
      postalCode: "23552",
      districtId: "district-luebeck",
      location: { type: "Point", coordinates: [10.68, 53.87] },
    });
    const b3NoCoords = () => ({
      id: "b3",
      companyId: "c1",
      city: "Plön",
      postalCode: "24306",
      districtId: "district-ploen",
      location: null,
    });
    const foreign = () => ({ ...b2(), id: "bx", companyId: "other" });
    const branches = () => ({
      b1: branch(),
      b2: b2(),
      b3: b3NoCoords(),
      bx: foreign(),
    });
    const stored = () => OfferManager.storeOffer.firstCall.args[0];

    beforeEach(() => {
      CompanyBranchManager.getBranch.callsFake(
        async (t, id) => branches()[id] || null,
      );
    });

    const existingOffer = (over = {}) => ({
      id: "o1",
      tenantId: "kg",
      companyId: "c1",
      branchId: "b1",
      status: "Entwurf",
      publishedAt: null,
      reviewNote: "",
      created: 5,
      views: 0,
      location: null,
      additionalLocations: [
        {
          branchId: "b2",
          city: "Lübeck",
          postalCode: "23552",
          districtId: "district-luebeck",
          location: { type: "Point", coordinates: [10.68, 53.87] },
        },
      ],
      ...over,
    });

    it("createOffer snapshots head office and branches given in additionalBranchIds", async () => {
      await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ additionalBranchIds: ["", "b2"] }),
      );
      expect(stored().additionalLocations).to.deep.equal([
        {
          branchId: "",
          city: "Kiel",
          postalCode: "24103",
          districtId: "district-kiel",
          location: { type: "Point", coordinates: [9.99, 54.07] },
        },
        {
          branchId: "b2",
          city: "Lübeck",
          postalCode: "23552",
          districtId: "district-luebeck",
          location: { type: "Point", coordinates: [10.68, 53.87] },
        },
      ]);
    });

    it("createOffer without additionalBranchIds stores an empty list", async () => {
      await OfferService.createOffer("kg", "c1", basePayload());
      expect(stored().additionalLocations).to.deep.equal([]);
    });

    it("createOffer drops duplicates and the main location from additionalBranchIds", async () => {
      await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ additionalBranchIds: ["b1", " b2 ", "b2"] }),
      );
      expect(stored().additionalLocations.map((l) => l.branchId)).to.deep.equal(
        ["b2"],
      );
    });

    it("createOffer drops the head office when it is the main location", async () => {
      await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ branchId: "", additionalBranchIds: ["", "b2", ""] }),
      );
      expect(stored().additionalLocations.map((l) => l.branchId)).to.deep.equal(
        ["b2"],
      );
    });

    it("createOffer stores a site without coordinates with location null", async () => {
      await OfferService.createOffer(
        "kg",
        "c1",
        basePayload({ additionalBranchIds: ["b3"] }),
      );
      expect(stored().additionalLocations[0]).to.include({
        branchId: "b3",
        city: "Plön",
        location: null,
      });
    });

    it("createOffer rejects a branch of another company", async () => {
      let error;
      try {
        await OfferService.createOffer(
          "kg",
          "c1",
          basePayload({ additionalBranchIds: ["b2", "bx"] }),
        );
      } catch (e) {
        error = e;
      }
      expect(error).to.deep.include({
        message: "Invalid additional branch",
        status: 400,
      });
      expect(OfferManager.storeOffer.called).to.equal(false);
    });

    it("createOffer rejects an unknown branch id", async () => {
      await expectStatus(
        () =>
          OfferService.createOffer(
            "kg",
            "c1",
            basePayload({ additionalBranchIds: ["nope"] }),
          ),
        400,
      );
      expect(OfferManager.storeOffer.called).to.equal(false);
    });

    it("createOffer rejects a non-array additionalBranchIds", async () => {
      let error;
      try {
        await OfferService.createOffer(
          "kg",
          "c1",
          basePayload({ additionalBranchIds: "b2" }),
        );
      } catch (e) {
        error = e;
      }
      expect(error).to.deep.include({
        message: "Invalid additional branches",
        status: 400,
      });
    });

    it("createOffer rejects more than 20 additional locations", async () => {
      const ids = Array.from({ length: 21 }, (_, i) => `x${i}`);
      let error;
      try {
        await OfferService.createOffer(
          "kg",
          "c1",
          basePayload({ additionalBranchIds: ids }),
        );
      } catch (e) {
        error = e;
      }
      expect(error).to.deep.include({
        message: "Too many additional locations (max 20)",
        status: 400,
      });
      expect(OfferManager.storeOffer.called).to.equal(false);
    });

    it("updateOffer keeps existing additionalLocations when the payload has no additionalBranchIds", async () => {
      const existing = existingOffer();
      OfferManager.getOffer.resolves(existing);
      await OfferService.updateOffer("kg", "c1", "o1", basePayload());
      expect(stored().additionalLocations).to.deep.equal(
        existing.additionalLocations,
      );
    });

    it("updateOffer keeps a legacy offer without the field at an empty list", async () => {
      OfferManager.getOffer.resolves(
        existingOffer({ additionalLocations: undefined }),
      );
      await OfferService.updateOffer("kg", "c1", "o1", basePayload());
      expect(stored().additionalLocations).to.deep.equal([]);
    });

    it("updateOffer removes an additional location that became the main location", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ branchId: "b2" }),
      );
      expect(stored().branchId).to.equal("b2");
      expect(stored().additionalLocations).to.deep.equal([]);
    });

    it("updateOffer removes the main location from a submitted list too", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ branchId: "b2", additionalBranchIds: ["b2", "b1"] }),
      );
      expect(stored().additionalLocations.map((l) => l.branchId)).to.deep.equal(
        ["b1"],
      );
    });

    it("updateOffer with an empty array clears additionalLocations", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ additionalBranchIds: [] }),
      );
      expect(stored().additionalLocations).to.deep.equal([]);
    });

    it("updateOffer replaces the list when additionalBranchIds is given", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ additionalBranchIds: ["b3"] }),
      );
      expect(stored().additionalLocations.map((l) => l.branchId)).to.deep.equal(
        ["b3"],
      );
    });

    it("updateOffer rejects a foreign branch and stores nothing", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      await expectStatus(
        () =>
          OfferService.updateOffer(
            "kg",
            "c1",
            "o1",
            basePayload({ additionalBranchIds: ["bx"] }),
          ),
        400,
      );
      expect(OfferManager.storeOffer.called).to.equal(false);
    });
  });

  describe("public", () => {
    it("getPublicOffer: 404 for a non-online offer", async () => {
      OfferManager.getOffer.resolves({ id: "o1", status: "Entwurf" });
      await expectStatus(() => OfferService.getPublicOffer("kg", "o1"), 404);
    });
    it("getPublicOffer: increments views and hides reviewNote", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        status: "Online",
        views: 4,
        reviewNote: "secret",
        location: null,
      });
      const dto = await OfferService.getPublicOffer("kg", "o1");
      expect(OfferManager.incrementViews.calledOnce).to.equal(true);
      expect(dto.views).to.equal(5);
      expect(dto).to.not.have.property("reviewNote");
      expect(dto.media).to.deep.equal([]);
    });
    it("getPublicOffer: attaches public media[] without fileName", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        status: "Online",
        views: 0,
        location: null,
      });
      OfferMediaManager.getMediaByOffer.resolves([
        {
          id: "m1",
          offerId: "o1",
          url: "http://x/a",
          fileName: "public/offer-media/a",
          type: "image",
          created: 1,
        },
      ]);
      const dto = await OfferService.getPublicOffer("kg", "o1");
      expect(dto.media).to.have.length(1);
      expect(dto.media[0]).to.include({
        id: "m1",
        url: "http://x/a",
        type: "image",
      });
      expect(dto.media[0]).to.not.have.property("fileName");
    });
    it("searchPublicOffers: returns public DTOs without reviewNote", async () => {
      OfferManager.searchOnline.resolves([
        { id: "o1", status: "Online", reviewNote: "x", location: null },
      ]);
      const list = await OfferService.searchPublicOffers("kg", {});
      expect(list).to.have.length(1);
      expect(list[0]).to.not.have.property("reviewNote");
      expect(list[0]).to.not.have.property("contactPersons");
      expect(list[0]).to.not.have.property("media");
    });
  });

  describe("ownership", () => {
    it("getCompanyOffer: 404 when the offer belongs to another company", async () => {
      OfferManager.getOffer.resolves({ id: "o1", companyId: "other" });
      await expectStatus(
        () => OfferService.getCompanyOffer("kg", "c1", "o1"),
        404,
      );
    });
    it("deleteOffer: removes the offer, its media, its applications and its bookmarks", async () => {
      OfferManager.getOffer.resolves({ id: "o1", companyId: "c1" });
      await OfferService.deleteOffer("kg", "c1", "o1");
      expect(
        ApplicationServiceMock.deleteByOffer.calledWith("kg", "o1"),
      ).to.equal(true);
      expect(
        OfferBookmarkManager.removeByOffer.calledWith("kg", "o1"),
      ).to.equal(true);
      expect(OfferMediaManager.removeByOffer.calledWith("kg", "o1")).to.equal(
        true,
      );
      expect(OfferManager.removeOffer.calledWith("kg", "o1")).to.equal(true);
    });
  });

  describe("updateOffer", () => {
    const existingOffer = (over = {}) => ({
      id: "o1",
      tenantId: "kg",
      companyId: "c1",
      branchId: "b1",
      status: "Online",
      publishedAt: 1000,
      reviewNote: "old note",
      created: 5,
      views: 9,
      location: null,
      ...over,
    });

    it("updateOffer rejects a payload without internship type", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      let error;
      try {
        await OfferService.updateOffer(
          "kg",
          "c1",
          "o1",
          basePayload({ internshipTypeId: "" }),
        );
      } catch (e) {
        error = e;
      }
      expect(error).to.deep.include({
        message: "Internship type is required",
        status: 400,
      });
      expect(OfferManager.storeOffer.called).to.equal(false);
    });

    it("approveOffer, rejectOffer, deactivateOffer, reactivateOffer and archiveOffer still work for an offer without internship type", async () => {
      const noType = (status) => ({
        id: "o1",
        companyId: "c1",
        status,
        internshipTypeId: "",
      });
      OfferManager.getOffer.resolves(noType("In Prüfung"));
      expect((await OfferService.approveOffer("kg", "o1")).status).to.equal(
        "Online",
      );
      expect(
        (await OfferService.rejectOffer("kg", "o1", "Mehr Details")).status,
      ).to.equal("Entwurf");
      OfferManager.getOffer.resolves(noType("Online"));
      expect((await OfferService.deactivateOffer("kg", "o1")).status).to.equal(
        "Archiv",
      );
      expect(
        (await OfferService.archiveOffer("kg", "c1", "o1")).status,
      ).to.equal("Archiv");
      OfferManager.getOffer.resolves(noType("Archiv"));
      expect((await OfferService.reactivateOffer("kg", "o1")).status).to.equal(
        "Online",
      );
      expect(OfferManager.storeOffer.callCount).to.equal(5);
    });

    it("preserves status/publishedAt/reviewNote when the payload omits status (no silent unpublish)", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload(),
      );
      expect(dto.status).to.equal("Online");
      expect(dto.publishedAt).to.equal(1000);
      expect(dto.reviewNote).to.equal("old note");
    });

    it("re-snapshots the branch location on update", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload(),
      );
      expect(dto.city).to.equal("Kiel");
      expect(dto.lat).to.equal(54.32);
    });

    it("ignores an explicit Entwurf on an Online offer (no self-unpublish)", async () => {
      OfferManager.getOffer.resolves(existingOffer());
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ status: "Entwurf" }),
      );
      expect(dto.status).to.equal("Online");
      expect(dto.publishedAt).to.equal(1000);
      expect(dto.reviewNote).to.equal("old note");
    });

    it("does not republish an admin-archived offer (Archiv stays Archiv)", async () => {
      OfferManager.getOffer.resolves(
        existingOffer({ status: "Archiv", publishedAt: null, reviewNote: "" }),
      );
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ status: "In Prüfung" }),
      );
      expect(dto.status).to.equal("Archiv");
    });

    it("submits a draft for review (Entwurf → In Prüfung, direct-publish OFF): clears the note, stays unpublished", async () => {
      OfferManager.getOffer.resolves(
        existingOffer({ status: "Entwurf", publishedAt: null }),
      );
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ status: "In Prüfung" }),
      );
      expect(dto.status).to.equal("In Prüfung");
      expect(dto.publishedAt).to.equal(null);
      expect(dto.reviewNote).to.equal("");
    });

    it("withdraws a pending offer back to Entwurf (In Prüfung → Entwurf)", async () => {
      OfferManager.getOffer.resolves(
        existingOffer({ status: "In Prüfung", publishedAt: null }),
      );
      const dto = await OfferService.updateOffer(
        "kg",
        "c1",
        "o1",
        basePayload({ status: "Entwurf" }),
      );
      expect(dto.status).to.equal("Entwurf");
      expect(dto.publishedAt).to.equal(null);
    });

    it("404 when the offer belongs to another company", async () => {
      OfferManager.getOffer.resolves(existingOffer({ companyId: "other" }));
      await expectStatus(
        () => OfferService.updateOffer("kg", "c1", "o1", basePayload()),
        404,
      );
    });
  });

  describe("offer media", () => {
    it("addOfferMedia returns a clean DTO", async () => {
      const m = await OfferService.addOfferMedia("kg", "o1", {
        url: "u",
        fileName: "f",
        type: "image",
      });
      expect(m.offerId).to.equal("o1");
      expect(m.type).to.equal("image");
      expect(OfferMediaManager.storeMedia.calledOnce).to.equal(true);
    });

    it("removeOfferMedia returns the media (so the file can be cleaned up)", async () => {
      OfferMediaManager.getMedia.resolves({
        id: "m1",
        offerId: "o1",
        url: "http://x/?name=/p/f",
        fileName: "p/f",
        type: "image",
      });
      const m = await OfferService.removeOfferMedia("kg", "o1", "m1");
      expect(OfferMediaManager.removeMedia.calledWith("kg", "m1")).to.equal(
        true,
      );
      expect(m.url).to.equal("http://x/?name=/p/f");
    });

    it("removeOfferMedia 404 when the media belongs to another offer (cross-offer guard)", async () => {
      OfferMediaManager.getMedia.resolves({ id: "m1", offerId: "OTHER" });
      await expectStatus(
        () => OfferService.removeOfferMedia("kg", "o1", "m1"),
        404,
      );
      expect(OfferMediaManager.removeMedia.called).to.equal(false);
    });
  });

  describe("approve — publishedAt preservation", () => {
    it("re-approving an offer keeps its original publishedAt", async () => {
      OfferManager.getOffer.resolves({
        id: "o1",
        status: "In Prüfung",
        publishedAt: 4242,
      });
      const dto = await OfferService.approveOffer("kg", "o1");
      expect(dto.status).to.equal("Online");
      expect(dto.publishedAt).to.equal(4242);
    });
  });

  describe("getCompanyStats", () => {
    const offer = (over = {}) => ({
      id: "o",
      companyId: "c1",
      branchId: "",
      industryId: "",
      internshipTypeId: "",
      districtId: "",
      status: "Entwurf",
      views: 0,
      ...over,
    });

    it("empty company → zeros and empty arrays", async () => {
      OfferManager.getOffersByCompany.resolves([]);
      const s = await OfferService.getCompanyStats("kg", "c1");
      expect(s.total).to.equal(0);
      expect(s.byStatus).to.deep.equal({
        Entwurf: 0,
        "In Prüfung": 0,
        Online: 0,
        Archiv: 0,
      });
      expect(s.totalViews).to.equal(0);
      expect(s.byBranch).to.deep.equal([]);
      expect(s.byIndustry).to.deep.equal([]);
    });

    it("counts total, by status and total views", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({ status: "Online", views: 10 }),
        offer({ status: "Online", views: 5 }),
        offer({ status: "Entwurf", views: 1 }),
        offer({ status: "In Prüfung" }),
        offer({ status: "Archiv", views: 2 }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1");
      expect(s.total).to.equal(5);
      expect(s.byStatus).to.deep.equal({
        Entwurf: 1,
        "In Prüfung": 1,
        Online: 2,
        Archiv: 1,
      });
      expect(s.totalViews).to.equal(18);
    });

    it("aggregates per branch with online counts (incl. company-level '')", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({ branchId: "b1", status: "Online" }),
        offer({ branchId: "b1", status: "Entwurf" }),
        offer({ branchId: "", status: "Online" }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1");
      const b1 = s.byBranch.find((b) => b.branchId === "b1");
      const hq = s.byBranch.find((b) => b.branchId === "");
      expect(b1).to.deep.equal({ branchId: "b1", total: 2, online: 1 });
      expect(hq).to.deep.equal({ branchId: "", total: 1, online: 1 });
    });

    it("aggregates by industry, internship type and district", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({
          industryId: "industry-it",
          internshipTypeId: "internship_type-schulpraktikum",
          districtId: "district-kiel",
        }),
        offer({ industryId: "industry-it", districtId: "district-kiel" }),
        offer({ industryId: "industry-handwerk" }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1");
      expect(s.byIndustry).to.have.deep.members([
        { id: "industry-it", count: 2 },
        { id: "industry-handwerk", count: 1 },
      ]);
      expect(s.byInternshipType).to.deep.equal([
        { id: "internship_type-schulpraktikum", count: 1 },
      ]);
      expect(s.byDistrict).to.deep.equal([{ id: "district-kiel", count: 2 }]);
    });

    it("applies branchId and industryId filters", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({ branchId: "b1", industryId: "industry-it", status: "Online" }),
        offer({ branchId: "b2", industryId: "industry-it", status: "Online" }),
        offer({
          branchId: "b1",
          industryId: "industry-handwerk",
          status: "Online",
        }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1", {
        branchId: "b1",
        industryId: "industry-it",
      });
      expect(s.total).to.equal(1);
      expect(s.byStatus.Online).to.equal(1);
    });

    it("branchId '' filters to company-level offers only", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({ branchId: "" }),
        offer({ branchId: "" }),
        offer({ branchId: "b1" }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1", {
        branchId: "",
      });
      expect(s.total).to.equal(2);
    });

    it("omitted branchId counts offers across all branches", async () => {
      OfferManager.getOffersByCompany.resolves([
        offer({ branchId: "" }),
        offer({ branchId: "b1" }),
        offer({ branchId: "b2" }),
      ]);
      const s = await OfferService.getCompanyStats("kg", "c1");
      expect(s.total).to.equal(3);
    });
  });
});

describe("OfferManager — listForModeration missingType", () => {
  let captured;
  let OfferManager3;

  beforeEach(() => {
    captured = { queries: [] };
    const FakeModel = {
      countDocuments: async (query) => {
        captured.countQuery = query;
        return 0;
      },
      find(query) {
        captured.query = query;
        const chain = {
          sort: () => chain,
          limit: () => chain,
          skip: () => chain,
          then: (resolve) => resolve([]),
        };
        return chain;
      },
    };
    mock("../../src/commons/data-managers/models/offerModel", FakeModel);
    OfferManager3 = mock.reRequire(
      "../../src/commons/data-managers/offer-manager",
    );
  });

  afterEach(() => {
    mock.stopAll();
  });

  it("listForModeration with missingType only matches offers whose internshipTypeId is empty", async () => {
    await OfferManager3.listForModeration("kg", {
      status: "Online",
      missingType: true,
      limit: 10,
    });
    expect(captured.query.status).to.equal("Online");
    expect(captured.query.internshipTypeId).to.deep.equal({ $in: ["", null] });
    expect(captured.countQuery.internshipTypeId).to.deep.equal({
      $in: ["", null],
    });
    expect(captured.countQuery.status).to.equal("Online");
  });

  it("listForModeration without missingType leaves internshipTypeId unfiltered", async () => {
    await OfferManager3.listForModeration("kg", { limit: 10 });
    expect(captured.query).to.not.have.property("internshipTypeId");
    expect(captured.countQuery).to.not.have.property("internshipTypeId");
  });
});

describe("OfferManager — searchOnline query building", () => {
  let sandbox;
  let captured;
  let OfferManager2;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    captured = { pipelines: [], geoResults: {} };
    const FakeModel = {
      find(query) {
        captured.query = query;
        const chain = {
          sort: () => chain,
          limit: (n) => {
            captured.limit = n;
            return chain;
          },
          skip: (n) => {
            captured.skip = n;
            return chain;
          },
          then: (resolve) => resolve([]),
        };
        return chain;
      },
      aggregate(pipeline) {
        captured.pipelines.push(pipeline);
        const key = pipeline[0].$geoNear.key;
        return Promise.resolve(captured.geoResults[key] || []);
      },
      hydrate: (doc) => ({ toEntity: () => doc }),
    };
    mock("../../src/commons/data-managers/models/offerModel", FakeModel);
    OfferManager2 = mock.reRequire(
      "../../src/commons/data-managers/offer-manager",
    );
  });

  afterEach(() => {
    sandbox.restore();
    mock.stopAll();
  });

  it("always restricts to tenant + status Online", async () => {
    await OfferManager2.searchOnline("kg", {});
    expect(captured.query.tenantId).to.equal("kg");
    expect(captured.query.status).to.equal("Online");
  });

  it("q searches title + requirements + additionalInfo, regex-escaped", async () => {
    await OfferManager2.searchOnline("kg", { q: "(a+)+$" });
    const or = captured.query.$and[0].$or;
    expect(or.map((clause) => Object.keys(clause)[0])).to.deep.equal([
      "title",
      "requirements",
      "additionalInfo",
    ]);
    expect(or[0].title.$regex).to.equal("\\(a\\+\\)\\+\\$");
    expect(or[0].title.$options).to.equal("i");
  });

  it("runs one $geoNear per location key with the shared filter", async () => {
    await OfferManager2.searchOnline("kg", {
      lat: 54.3,
      lng: 10.1,
      radiusMeters: 30000,
      industryId: "industry-it",
      excludeCompanyIds: ["blocked"],
    });
    expect(captured.pipelines).to.have.length(2);
    const stages = captured.pipelines.map((p) => p[0].$geoNear);
    expect(stages.map((g) => g.key)).to.deep.equal([
      "location",
      "additionalLocations.location",
    ]);
    for (const geoNear of stages) {
      expect(geoNear.near).to.deep.equal({
        type: "Point",
        coordinates: [10.1, 54.3],
      });
      expect(geoNear.distanceField).to.equal("_dist");
      expect(geoNear.maxDistance).to.equal(30000);
      expect(geoNear.spherical).to.equal(true);
      // same filter as every other search, incl. blocked companies
      expect(geoNear.query).to.deep.equal({
        tenantId: "kg",
        status: "Online",
        industryId: "industry-it",
        $and: [{ companyId: { $nin: ["blocked"] } }],
      });
    }
    // $geoNear is the first stage; window = skip + limit
    expect(captured.pipelines[0][2]).to.deep.equal({ $limit: 50 });
    expect(captured.pipelines[0][1].$sort).to.deep.equal({
      _dist: 1,
      publishedAt: -1,
      id: 1,
    });
  });

  it("radius search falls back to main locations when the additional pipeline fails", async () => {
    captured.geoResults.location = [{ id: "a", _dist: 5 }];
    const model = require("../../src/commons/data-managers/models/offerModel");
    const aggregate = model.aggregate;
    model.aggregate = (pipeline) =>
      pipeline[0].$geoNear.key === "additionalLocations.location"
        ? Promise.reject(new Error("no index"))
        : aggregate(pipeline);
    const result = await OfferManager2.searchOnline("kg", {
      lat: 54.3,
      lng: 10.1,
      radiusMeters: 1000,
    });
    expect(result.map((o) => o.id)).to.deep.equal(["a"]);
  });

  it("radius search rejects when the main pipeline fails", async () => {
    const model = require("../../src/commons/data-managers/models/offerModel");
    const aggregate = model.aggregate;
    model.aggregate = (pipeline) =>
      pipeline[0].$geoNear.key === "location"
        ? Promise.reject(new Error("main down"))
        : aggregate(pipeline);
    let error;
    try {
      await OfferManager2.searchOnline("kg", {
        lat: 54.3,
        lng: 10.1,
        radiusMeters: 1000,
      });
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.equal("main down");
  });

  it("geo filter query without district/city equals the former query", async () => {
    await OfferManager2.searchOnline("kg", {
      lat: 54.3,
      lng: 10.1,
      radiusMeters: 1000,
    });
    expect(captured.pipelines[0][0].$geoNear.query).to.deep.equal({
      tenantId: "kg",
      status: "Online",
    });
  });

  it("district filter matches main or additional location", async () => {
    await OfferManager2.searchOnline("kg", { districtId: "d1" });
    expect(captured.query.$and).to.deep.equal([
      {
        $or: [{ districtId: "d1" }, { "additionalLocations.districtId": "d1" }],
      },
    ]);
    expect(captured.query).to.not.have.property("districtId");
  });

  it("city filter matches main or additional location", async () => {
    await OfferManager2.searchOnline("kg", { city: "Kiel" });
    expect(captured.query.$and).to.deep.equal([
      { $or: [{ city: "Kiel" }, { "additionalLocations.city": "Kiel" }] },
    ]);
    expect(captured.query).to.not.have.property("city");
  });

  const GEO = { lat: 54.3, lng: 10.1, radiusMeters: 30000 };
  const doc = (id, dist, publishedAt = "2026-01-01") => ({
    id,
    _dist: dist,
    publishedAt: new Date(publishedAt),
  });

  it("radius search returns an offer once when main and additional location are both in range, at the nearer distance", async () => {
    captured.geoResults = {
      location: [doc("a", 900), doc("b", 500)],
      "additionalLocations.location": [doc("a", 300)],
    };
    const result = await OfferManager2.searchOnline("kg", GEO);
    expect(result.map((o) => [o.id, o._dist])).to.deep.equal([
      ["a", 300],
      ["b", 500],
    ]);
  });

  it("radius search finds an offer only by its additional location", async () => {
    captured.geoResults = {
      "additionalLocations.location": [doc("only-extra", 700)],
    };
    const result = await OfferManager2.searchOnline("kg", GEO);
    expect(result.map((o) => o.id)).to.deep.equal(["only-extra"]);
  });

  it("radius search sorts merged results by distance and applies offset and limit after merging", async () => {
    captured.geoResults = {
      location: [doc("a", 100), doc("c", 300), doc("e", 500)],
      "additionalLocations.location": [doc("b", 200), doc("d", 400)],
    };
    const page1 = await OfferManager2.searchOnline("kg", {
      ...GEO,
      limit: 2,
      offset: 0,
    });
    const page2 = await OfferManager2.searchOnline("kg", {
      ...GEO,
      limit: 2,
      offset: 2,
    });
    const page3 = await OfferManager2.searchOnline("kg", {
      ...GEO,
      limit: 2,
      offset: 4,
    });
    expect(page1.map((o) => o.id)).to.deep.equal(["a", "b"]);
    expect(page2.map((o) => o.id)).to.deep.equal(["c", "d"]);
    expect(page3.map((o) => o.id)).to.deep.equal(["e"]);
    // each pipeline fetches skip + limit offers
    expect(captured.pipelines[captured.pipelines.length - 1][2]).to.deep.equal({
      $limit: 6,
    });
  });

  it("breaks distance ties by publishedAt descending, then id", () => {
    const merged = OfferManager2.mergeByNearestDistance(
      [
        [
          doc("b", 100, "2026-01-01"),
          doc("a", 100, "2026-01-01"),
          doc("new", 100, "2026-03-01"),
        ],
      ],
      0,
      10,
    );
    expect(merged.map((o) => o.id)).to.deep.equal(["new", "a", "b"]);
  });

  it("caps the per-pipeline window", async () => {
    await OfferManager2.searchOnline("kg", { ...GEO, offset: 50000 });
    expect(captured.pipelines[0][2]).to.deep.equal({ $limit: 10000 });
  });

  it("search without geo filter is sorted by publishedAt and created as before", async () => {
    let sorted;
    const origFind = OfferManager2.searchOnline;
    expect(origFind).to.be.a("function");
    // re-mock with sort capture
    mock("../../src/commons/data-managers/models/offerModel", {
      find() {
        const chain = {
          sort: (spec) => {
            sorted = spec;
            return chain;
          },
          limit: () => chain,
          skip: () => chain,
          then: (resolve) => resolve([]),
        };
        return chain;
      },
    });
    const Fresh = mock.reRequire(
      "../../src/commons/data-managers/offer-manager",
    );
    await Fresh.searchOnline("kg", { districtId: "d1" });
    expect(sorted).to.deep.equal({ publishedAt: -1, created: -1 });
  });

  it("passes through exact filters", async () => {
    await OfferManager2.searchOnline("kg", {
      industryId: "industry-it",
      companyId: "c1",
    });
    expect(captured.query.industryId).to.equal("industry-it");
    expect(captured.query.companyId).to.equal("c1");
    expect(captured.query).to.not.have.property("$and");
  });

  it("minAge filter matches no-minAge OR minAge<=age", async () => {
    await OfferManager2.searchOnline("kg", { minAge: 16 });
    expect(captured.query.$and[0].$or).to.deep.equal([
      { minAge: null },
      { minAge: { $lte: 16 } },
    ]);
  });

  it("combines q and minAge under $and (no clobbering)", async () => {
    await OfferManager2.searchOnline("kg", { q: "tischler", minAge: 16 });
    expect(captured.query.$and).to.have.length(2);
    expect(Object.keys(captured.query.$and[0].$or[0])).to.deep.equal(["title"]);
    expect(captured.query.$and[1].$or).to.deep.equal([
      { minAge: null },
      { minAge: { $lte: 16 } },
    ]);
  });

  it("companyIds becomes a $in filter", async () => {
    await OfferManager2.searchOnline("kg", { companyIds: ["c1", "c2"] });
    expect(captured.query.companyId).to.deep.equal({ $in: ["c1", "c2"] });
  });

  it("exact companyId takes precedence over companyIds", async () => {
    await OfferManager2.searchOnline("kg", {
      companyId: "c1",
      companyIds: ["c2"],
    });
    expect(captured.query.companyId).to.equal("c1");
  });

  it("applies a default result cap and offset of 0", async () => {
    await OfferManager2.searchOnline("kg", {});
    expect(captured.limit).to.equal(50);
    expect(captured.skip).to.equal(0);
  });

  it("clamps an oversized limit to the max and applies the offset", async () => {
    await OfferManager2.searchOnline("kg", { limit: 5000, offset: 20 });
    expect(captured.limit).to.equal(2000);
    expect(captured.skip).to.equal(20);
  });
});

describe("OfferService — searchPublicOffers (company-name resolution)", () => {
  let sandbox;
  let CompanyManager;
  let OfferManager3;
  let OfferService3;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    CompanyManager = {
      getCompanyIdsByName: sandbox.stub().resolves([]),
      getBlockedCompanyIds: sandbox.stub().resolves([]),
    };
    OfferManager3 = { searchOnline: sandbox.stub().resolves([]) };
    mock("../../src/commons/data-managers/company-manager", CompanyManager);
    mock("../../src/commons/data-managers/offer-manager", OfferManager3);
    OfferService3 = mock.reRequire(
      "../../src/commons/services/company/offer-service",
    );
  });

  afterEach(() => {
    sandbox.restore();
    mock.stopAll();
  });

  it("resolves a company name to companyIds and passes them to searchOnline", async () => {
    CompanyManager.getCompanyIdsByName.resolves(["c1", "c2"]);
    await OfferService3.searchPublicOffers("kg", { company: "nord" });
    expect(
      CompanyManager.getCompanyIdsByName.calledWith("kg", "nord"),
    ).to.equal(true);
    expect(
      OfferManager3.searchOnline.firstCall.args[1].companyIds,
    ).to.deep.equal(["c1", "c2"]);
  });

  it("returns [] when no company matches the name", async () => {
    CompanyManager.getCompanyIdsByName.resolves([]);
    const res = await OfferService3.searchPublicOffers("kg", {
      company: "zzz",
    });
    expect(res).to.deep.equal([]);
    expect(OfferManager3.searchOnline.called).to.equal(false);
  });

  it("does not resolve companyIds when no company name is given", async () => {
    await OfferService3.searchPublicOffers("kg", { industryId: "industry-it" });
    expect(CompanyManager.getCompanyIdsByName.called).to.equal(false);
    expect(OfferManager3.searchOnline.firstCall.args[1].companyIds).to.equal(
      undefined,
    );
  });
});

describe("OfferManager — updateLocationSnapshots filter", () => {
  let captured;
  let Manager;

  beforeEach(() => {
    captured = {};
    mock("../../src/commons/data-managers/models/offerModel", {
      updateMany: async (filter) => {
        // keep the first call: the main-location update
        captured.filter = captured.filter || filter;
        return { modifiedCount: 2 };
      },
    });
    Manager = mock.reRequire("../../src/commons/data-managers/offer-manager");
  });

  afterEach(() => {
    mock.stopAll();
  });

  const snapshot = {
    city: "Kiel",
    postalCode: "1",
    districtId: "d",
    location: null,
  };

  it("matches head-office offers with an empty, null or missing branchId", async () => {
    await Manager.updateLocationSnapshots("kg", "c1", "", snapshot);
    expect(captured.filter).to.deep.equal({
      tenantId: "kg",
      companyId: "c1",
      branchId: { $in: ["", null] },
    });
  });

  it("matches a real branch id exactly", async () => {
    await Manager.updateLocationSnapshots("kg", "c1", "b1", snapshot);
    expect(captured.filter.branchId).to.equal("b1");
  });
});

describe("OfferManager — additional location sync and branch count", () => {
  let calls;
  let Manager;

  beforeEach(() => {
    calls = [];
    mock("../../src/commons/data-managers/models/offerModel", {
      updateMany: async (filter, update, options) => {
        calls.push({ filter, update, options });
        return { modifiedCount: calls.length === 1 ? 2 : 3 };
      },
      countDocuments: async (filter) => {
        calls.push({ filter });
        return 4;
      },
    });
    Manager = mock.reRequire("../../src/commons/data-managers/offer-manager");
  });

  afterEach(() => {
    mock.stopAll();
  });

  const snapshot = {
    city: "Kiel",
    postalCode: "24103",
    districtId: "d1",
    location: { type: "Point", coordinates: [10, 54] },
  };

  it("updateLocationSnapshots also updates matching entries in additionalLocations and no other entries", async () => {
    const total = await Manager.updateLocationSnapshots(
      "kg",
      "c1",
      "b1",
      snapshot,
    );
    expect(total).to.equal(5);
    expect(calls).to.have.length(2);
    // main location update is unchanged
    expect(calls[0].filter).to.deep.equal({
      tenantId: "kg",
      companyId: "c1",
      branchId: "b1",
    });
    expect(calls[0].update).to.deep.equal({
      $set: {
        city: "Kiel",
        postalCode: "24103",
        districtId: "d1",
        location: snapshot.location,
      },
    });
    expect(calls[0].options).to.equal(undefined);
    // additional locations: scoped, only elements of this site, no main fields
    expect(calls[1].filter).to.deep.equal({
      tenantId: "kg",
      companyId: "c1",
      "additionalLocations.branchId": "b1",
    });
    expect(calls[1].update).to.deep.equal({
      $set: {
        "additionalLocations.$[l].city": "Kiel",
        "additionalLocations.$[l].postalCode": "24103",
        "additionalLocations.$[l].districtId": "d1",
        "additionalLocations.$[l].location": snapshot.location,
      },
    });
    expect(calls[1].options).to.deep.equal({
      arrayFilters: [{ "l.branchId": "b1" }],
    });
  });

  it("updates head-office entries of additionalLocations by their empty branchId", async () => {
    await Manager.updateLocationSnapshots("kg", "c1", "", snapshot);
    expect(calls[1].filter["additionalLocations.branchId"]).to.equal("");
    expect(calls[1].options.arrayFilters).to.deep.equal([{ "l.branchId": "" }]);
  });

  it("countByBranch counts offers that use the branch as additional location", async () => {
    const count = await Manager.countByBranch("kg", "c1", "b1");
    expect(count).to.equal(4);
    expect(calls[0].filter).to.deep.equal({
      tenantId: "kg",
      companyId: "c1",
      $or: [{ branchId: "b1" }, { "additionalLocations.branchId": "b1" }],
    });
  });
});

describe("OfferManager — additionalLocations persistence", () => {
  let updates;
  let Manager;
  let Offer;

  beforeEach(() => {
    updates = [];
    mock("../../src/commons/data-managers/models/offerModel", {
      updateOne: async (filter, update) => {
        updates.push(update);
      },
    });
    Manager = mock.reRequire("../../src/commons/data-managers/offer-manager");
    Offer = mock.reRequire("../../src/commons/entities/company/offer");
  });

  afterEach(() => {
    mock.stopAll();
  });

  it("storeOffer writes the loaded additionalLocations back unchanged", async () => {
    const entries = [
      {
        branchId: "b2",
        city: "Flensburg",
        postalCode: "24937",
        districtId: "d",
        location: null,
      },
    ];
    await Manager.storeOffer(
      new Offer({
        id: "o1",
        tenantId: "kg",
        companyId: "c1",
        additionalLocations: entries,
      }),
    );
    expect(updates[0].additionalLocations).to.deep.equal(entries);
  });
});
