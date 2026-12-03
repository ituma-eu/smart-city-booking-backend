const { expect } = require("chai");

describe("tenant router — GET /companies/public", () => {
  it("is registered before the authenticated /companies/:id and without auth middleware", () => {
    const router = require("../../src/platform/api/api-router-tenant-related");
    const getRoutes = router.stack
      .filter((layer) => layer.route && layer.route.methods.get)
      .map((layer) => layer.route);
    const pub = getRoutes.findIndex((r) => r.path === "/companies/public");
    const byId = getRoutes.findIndex((r) => r.path === "/companies/:id");
    expect(pub).to.be.greaterThan(-1);
    expect(byId).to.be.greaterThan(-1);
    expect(pub).to.be.lessThan(byId);
    // single handler = the controller itself, no isSignedIn in front of it
    expect(getRoutes[pub].stack).to.have.length(1);
  });
});
