/**
 * Required attachments in the checkout: a tenant that enforces them
 * (`enforceRequiredAttachments`) takes a self-booking only where every
 * attachment marked `required` of every booked bookable - a mandatory
 * add-on included - is confirmed with `accepted: true`. Without the
 * setting `required` stays a hint for the client, as before. The check
 * runs at every entrance of the self-booking, v1 and v2, single and group;
 * the group validation reports it per attempt where the request names the
 * confirmations. The administration's manual booking is not asked.
 */

const { expect } = require("chai");
const sinon = require("sinon");

const {
  installHarness,
  bookable,
  checkoutBody,
  TENANT,
  ADMIN,
  CUSTOMER,
  TIME_BEGIN,
  TIME_END,
  DAY,
} = require("./helpers/booking-lifecycle-harness");
const {
  CHECKOUT_REASONS,
} = require("../src/commons/services/checkout/checkout-reasons");
const {
  CHECK_TYPES,
} = require("../src/commons/availability/checkout-check-types");
const {
  TenantController,
} = require("../src/platform/api/controllers/tenant-controller");
const TenantManager = require("../src/commons/data-managers/tenant-manager");
const Tenant = require("../src/commons/entities/tenant/tenant");

const RULES = {
  id: "rules",
  title: "Hausordnung",
  type: "file",
  url: "https://example.test/hausordnung.pdf",
  required: true,
};
const FLYER = {
  id: "flyer",
  title: "Flyer",
  type: "file",
  url: "https://example.test/flyer.pdf",
  required: false,
};
const TERMS = {
  id: "terms",
  title: "Versicherungsbedingungen",
  type: "file",
  url: "https://example.test/bedingungen.pdf",
  required: true,
};

const accepted = (...ids) => ids.map((id) => ({ id, accepted: true }));

function fixtures() {
  return {
    // A room with one attachment to confirm and one for information.
    "house-room": bookable({
      id: "house-room",
      title: "Raum mit Hausordnung",
      attachments: [RULES, FLYER],
    }),
    // A room without attachments that brings a mandatory add-on with one.
    "insured-room": bookable({
      id: "insured-room",
      title: "Raum mit Versicherung",
      checkoutBookableIds: [{ bookableId: "insurance", mandatory: true }],
    }),
    insurance: bookable({
      id: "insurance",
      title: "Versicherung",
      type: "product",
      isScheduleRelated: false,
      attachments: [TERMS],
    }),
    // A room nobody can book at the moment.
    "closed-room": bookable({
      id: "closed-room",
      title: "Geschlossener Raum",
      isBookable: false,
      attachments: [RULES],
    }),
    // Booked by direct link alone: not listed, for one customer.
    "unlisted-room": bookable({
      id: "unlisted-room",
      title: "Raum ohne Katalogeintrag",
      isPublic: false,
      permittedUsers: [CUSTOMER],
      attachments: [RULES],
    }),
  };
}

describe("required attachments in the checkout", function () {
  this.timeout(20000);

  let h;

  before(async function () {
    h = await installHarness({ bookables: fixtures() });
  });

  after(async function () {
    sinon.restore();
    await h.close();
  });

  afterEach(function () {
    delete h.tenant.enforceRequiredAttachments;
    h.store.clear();
    h.groups.clear();
    h.takeEffects();
  });

  const post = (path, body, userId = CUSTOMER) => {
    let req = h.api().post(path);
    if (userId) req = req.set(h.as(userId));
    return req.send(body);
  };

  const single = (bookableId, overrides) =>
    post(`/api/v2/${TENANT}/checkout`, checkoutBody(bookableId, overrides));

  /** The v2 group body: two slots of one bookable. */
  const groupBody = (bookableId, overrides = {}) => ({
    bookableItems: [{ bookableId, amount: 1 }],
    bookingAttempts: [
      { timeBegin: TIME_BEGIN, timeEnd: TIME_END },
      { timeBegin: TIME_BEGIN + DAY, timeEnd: TIME_END + DAY },
    ],
    name: "Erika Muster",
    mail: CUSTOMER,
    paymentProvider: "giroCockpit",
    ...overrides,
  });

  /** The legacy group body: every slot carries its own confirmations. */
  const legacyGroupBody = (bookableId, attachmentStatus) => {
    const slot = (timeBegin, timeEnd) => ({
      timeBegin,
      timeEnd,
      bookableItems: [{ bookableId, amount: 1, bookable: { id: bookableId } }],
      ...(attachmentStatus && { attachmentStatus }),
    });
    return {
      bookingAttempts: [
        slot(TIME_BEGIN, TIME_END),
        slot(TIME_BEGIN + DAY, TIME_END + DAY),
      ],
      contactData: { name: "Erika Muster", mail: CUSTOMER },
      paymentProvider: "giroCockpit",
    };
  };

  function expectRefusal(error, bookableId, attachments) {
    expect(error.reason).to.equal(CHECKOUT_REASONS.ATTACHMENT_REQUIRED);
    expect(error.checkType).to.equal(CHECK_TYPES.ATTACHMENT_REQUIRED);
    expect(error.params.bookableId).to.equal(bookableId);
    expect(error.params.attachments).to.deep.equal(attachments);
  }

  const storedAttachment = (booking, id) =>
    booking.attachments.find((attachment) => attachment.title === id);

  describe("a tenant that does not enforce them (the default)", function () {
    it("is the default of a tenant", function () {
      expect(
        new Tenant({ id: "t", name: "Verein" }).enforceRequiredAttachments,
      ).to.equal(false);
    });

    it("books without a confirmation, as before, and stores none", async function () {
      const body = checkoutBody("house-room");
      delete body.attachmentStatus;
      const res = await post(`/api/v2/${TENANT}/checkout`, body);

      expect(res.body.success).to.equal(true);
      const stored = h.stored(res.body.data.booking.id);
      expect(storedAttachment(stored, RULES.title).accepted).to.equal(
        undefined,
      );
    });

    it("books with a declined attachment and stores the answer", async function () {
      const res = await single("house-room", {
        attachmentStatus: [{ id: RULES.id, accepted: false }],
      });

      expect(res.body.success).to.equal(true);
      const stored = h.stored(res.body.data.booking.id);
      expect(storedAttachment(stored, RULES.title).accepted).to.equal(false);
    });

    it("takes a group and validates it without a confirmation", async function () {
      const validation = await post(
        `/api/v2/${TENANT}/checkout/validate-group`,
        groupBody("house-room", { attachmentStatus: [] }),
      );
      expect(validation.body.data.allValid).to.equal(true);

      const group = await post(
        `/api/v2/${TENANT}/checkout/group`,
        groupBody("house-room"),
      );
      expect(group.body.success).to.equal(true);
      expect(h.store.size).to.equal(2);

      const legacy = await post(
        `/api/${TENANT}/checkout/group`,
        legacyGroupBody("house-room"),
      );
      expect(legacy.status).to.equal(200);
    });
  });

  describe("a tenant that enforces them", function () {
    beforeEach(function () {
      h.tenant.enforceRequiredAttachments = true;
    });

    describe("the single checkout", function () {
      const refused = {
        "no list at all": undefined,
        "an empty list": [],
        "a declined attachment": [{ id: RULES.id, accepted: false }],
        "a status without an answer": [{ id: RULES.id }],
        "an answer that is not `true`": [{ id: RULES.id, accepted: "true" }],
        "the confirmation of an unknown attachment": accepted("other"),
        "the confirmation of the optional attachment alone": accepted(FLYER.id),
        "a declined status in front of a confirmed one": [
          { id: RULES.id, accepted: false },
          { id: RULES.id, accepted: true },
        ],
      };

      for (const [name, attachmentStatus] of Object.entries(refused)) {
        it(`refuses ${name} and stores nothing`, async function () {
          const body = checkoutBody("house-room", { attachmentStatus });
          if (attachmentStatus === undefined) delete body.attachmentStatus;
          const res = await post(`/api/v2/${TENANT}/checkout`, body);

          expect(res.status).to.equal(200);
          expect(res.body.success).to.equal(false);
          expectRefusal(res.body.error, "house-room", [
            { id: RULES.id, title: RULES.title },
          ]);
          expect(h.store.size).to.equal(0);
          expect(h.takeEffects()).to.deep.equal([]);
        });
      }

      it("books with the required attachment confirmed and stores the confirmation", async function () {
        const res = await single("house-room", {
          attachmentStatus: accepted(RULES.id),
        });

        expect(res.body.success).to.equal(true);
        const stored = h.stored(res.body.data.booking.id);
        expect(storedAttachment(stored, RULES.title).accepted).to.equal(true);
        // The optional attachment needed no answer.
        expect(storedAttachment(stored, FLYER.title).accepted).to.equal(
          undefined,
        );
      });

      it("leaves a bookable without required attachments alone", async function () {
        const res = await single("room");

        expect(res.body.success).to.equal(true);
      });

      it("refuses a simulated checkout the same way", async function () {
        const res = await post(
          `/api/v2/${TENANT}/checkout?simulate=true`,
          checkoutBody("house-room"),
        );

        expect(res.body.success).to.equal(false);
        expectRefusal(res.body.error, "house-room", [
          { id: RULES.id, title: RULES.title },
        ]);
      });

      it("names what makes the bookable unbookable before the confirmation still to give", async function () {
        const res = await single("closed-room");

        expect(res.body.success).to.equal(false);
        expect(res.body.error.reason).to.equal(
          CHECKOUT_REASONS.BOOKABLE_NOT_BOOKABLE,
        );
      });

      it("the legacy checkout refuses with 409 and books with the confirmation", async function () {
        const refusal = await post(
          `/api/${TENANT}/checkout`,
          checkoutBody("house-room"),
        );
        expect(refusal.status).to.equal(409);
        expect(h.store.size).to.equal(0);

        const res = await post(
          `/api/${TENANT}/checkout`,
          checkoutBody("house-room", { attachmentStatus: accepted(RULES.id) }),
        );
        expect(res.status).to.equal(200);
        expect(h.store.size).to.equal(1);
      });
    });

    describe("a mandatory add-on with a required attachment", function () {
      it("refuses the booking of its parent, naming the add-on", async function () {
        const res = await single("insured-room");

        expect(res.body.success).to.equal(false);
        expectRefusal(res.body.error, "insurance", [
          { id: TERMS.id, title: TERMS.title },
        ]);
        expect(h.store.size).to.equal(0);
      });

      it("books with the add-on's attachment confirmed", async function () {
        const res = await single("insured-room", {
          attachmentStatus: accepted(TERMS.id),
        });

        expect(res.body.success).to.equal(true);
        const stored = h.stored(res.body.data.booking.id);
        expect(
          stored.bookableItems.map((item) => item.bookableId),
        ).to.deep.equal(["insured-room", "insurance"]);
        expect(storedAttachment(stored, TERMS.title).accepted).to.equal(true);
      });
    });

    describe("the group checkout", function () {
      it("refuses the group and stores no member", async function () {
        const res = await post(
          `/api/v2/${TENANT}/checkout/group`,
          groupBody("house-room"),
        );

        expect(res.status).to.equal(200);
        expect(res.body.success).to.equal(false);
        expectRefusal(res.body.error, "house-room", [
          { id: RULES.id, title: RULES.title },
        ]);
        expect(h.store.size).to.equal(0);
        expect(h.groups.size).to.equal(0);
      });

      it("books with the confirmation, which every member carries", async function () {
        const res = await post(
          `/api/v2/${TENANT}/checkout/group`,
          groupBody("house-room", { attachmentStatus: accepted(RULES.id) }),
        );

        expect(res.body.success).to.equal(true);
        const members = h.members(res.body.data.groupBooking.id);
        expect(members).to.have.length(2);
        for (const member of members) {
          expect(storedAttachment(member, RULES.title).accepted).to.equal(true);
        }
      });

      it("covers the mandatory add-on of the group's bookable", async function () {
        const refusal = await post(
          `/api/v2/${TENANT}/checkout/group`,
          groupBody("insured-room"),
        );
        expect(refusal.body.success).to.equal(false);
        expectRefusal(refusal.body.error, "insurance", [
          { id: TERMS.id, title: TERMS.title },
        ]);

        const res = await post(
          `/api/v2/${TENANT}/checkout/group`,
          groupBody("insured-room", { attachmentStatus: accepted(TERMS.id) }),
        );
        expect(res.body.success).to.equal(true);
      });

      it("the legacy group checkout refuses with 409 and books with the confirmation", async function () {
        const refusal = await post(
          `/api/${TENANT}/checkout/group`,
          legacyGroupBody("house-room"),
        );
        expect(refusal.status).to.equal(409);
        expect(h.store.size).to.equal(0);
        expect(h.groups.size).to.equal(0);

        const res = await post(
          `/api/${TENANT}/checkout/group`,
          legacyGroupBody("house-room", accepted(RULES.id)),
        );
        expect(res.status).to.equal(200);
        expect(h.store.size).to.equal(2);
      });
    });

    describe("the group validation", function () {
      const validate = (body) =>
        post(`/api/v2/${TENANT}/checkout/validate-group`, body);

      it("reports the missing confirmation per attempt", async function () {
        const res = await validate(
          groupBody("house-room", { attachmentStatus: [] }),
        );

        expect(res.status).to.equal(200);
        expect(res.body.success).to.equal(true);
        expect(res.body.data.allValid).to.equal(false);
        expect(res.body.data.totals).to.equal(null);
        expect(res.body.data.attempts).to.have.length(2);
        for (const attempt of res.body.data.attempts) {
          expect(attempt.success).to.equal(false);
          expectRefusal(attempt.error, "house-room", [
            { id: RULES.id, title: RULES.title },
          ]);
        }
      });

      it("is valid with the confirmation", async function () {
        const res = await validate(
          groupBody("house-room", { attachmentStatus: accepted(RULES.id) }),
        );

        expect(res.body.data.allValid).to.equal(true);
      });

      it("reports the add-on's attachment too", async function () {
        const res = await validate(
          groupBody("insured-room", { attachmentStatus: [] }),
        );

        expect(res.body.data.allValid).to.equal(false);
        expectRefusal(res.body.data.attempts[0].error, "insurance", [
          { id: TERMS.id, title: TERMS.title },
        ]);
      });

      it("validates the slots alone where the request names no confirmations", async function () {
        const res = await validate(groupBody("house-room"));

        expect(res.body.data.allValid).to.equal(true);
      });
    });

    it("the validation of a single item is about the slot alone", async function () {
      const res = await post(`/api/v2/${TENANT}/checkout/validate/house-room`, {
        start: TIME_BEGIN,
        end: TIME_END,
        amount: 1,
      });

      expect(res.body.success).to.equal(true);
    });

    it("the administration's manual booking is not asked", async function () {
      const booking = await h.manualBooking("house-room");

      expect(h.stored(booking.id)).to.be.an("object");
    });

    // That such a bookable is on no list and still booked by its id is the
    // decision matrix of `bookable-review-routes.test.js` ("free / null /
    // isPublic false: listed false, reachable true").
    it("holds a bookable booked by direct link alone to its attachments", async function () {
      const refusal = await single("unlisted-room");
      expect(refusal.body.success).to.equal(false);
      expectRefusal(refusal.body.error, "unlisted-room", [
        { id: RULES.id, title: RULES.title },
      ]);

      const res = await single("unlisted-room", {
        attachmentStatus: accepted(RULES.id),
      });
      expect(res.body.success).to.equal(true);
      expect(h.stored(res.body.data.booking.id).assignedUserId).to.equal(
        CUSTOMER,
      );

      // Somebody else is refused for the permission, confirmed or not.
      const other = await post(
        `/api/v2/${TENANT}/checkout`,
        checkoutBody("unlisted-room", {
          timeBegin: TIME_BEGIN + DAY,
          timeEnd: TIME_END + DAY,
          attachmentStatus: accepted(RULES.id),
        }),
        ADMIN,
      );
      expect(other.body.success).to.equal(false);
      expect(other.body.error.reason).to.equal(
        CHECKOUT_REASONS.PERMISSION_DENIED,
      );
    });
  });
});

describe("the tenant setting `enforceRequiredAttachments`", function () {
  afterEach(function () {
    sinon.restore();
  });

  it("is saved with the tenant", async function () {
    const tenant = new Tenant({ id: "tenant-1", name: "Tenant" });
    sinon.stub(TenantManager, "getTenant").resolves(tenant);
    const storeTenant = sinon
      .stub(TenantManager, "storeTenant")
      .callsFake(async (value) => value);
    const res = {
      status: sinon.stub().returnsThis(),
      send: sinon.stub().returnsThis(),
      sendStatus: sinon.stub().returnsThis(),
    };

    await TenantController.updateTenant(
      {
        user: { id: "admin-1" },
        body: { id: "tenant-1", enforceRequiredAttachments: true },
      },
      res,
    );

    expect(storeTenant.calledOnce).to.equal(true);
    expect(tenant.enforceRequiredAttachments).to.equal(true);
  });
});
