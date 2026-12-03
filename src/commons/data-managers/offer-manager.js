const Offer = require("../entities/company/offer");
const OfferModel = require("./models/offerModel");
const { escapeRegex } = require("../utilities/regex-utils");
const bunyan = require("bunyan");

const logger = bunyan.createLogger({
  name: "offer-manager.js",
  level: process.env.LOG_LEVEL || "info",
});

const DEFAULT_SEARCH_LIMIT = 50;
// generous cap so the map can render every matching marker (client paginates)
const MAX_SEARCH_LIMIT = 2000;

// sortable moderation fields (stored on the offer; no cross-collection sorts)
const MODERATION_SORT_FIELDS = ["title", "created", "publishedAt", "views"];

function moderationSortSpec(filters) {
  const field = MODERATION_SORT_FIELDS.includes(filters.sort)
    ? filters.sort
    : "created";
  const dir = filters.dir === "asc" ? 1 : -1;
  // secondary key keeps pagination stable when the primary has ties
  return field === "created" ? { created: dir } : { [field]: dir, created: -1 };
}

// fetch window per $geoNear pipeline (skip + limit), see searchOnlineByDistance
const MAX_GEO_WINDOW = 10000;
const GEO_KEYS = ["location", "additionalLocations.location"];

function timeOf(value) {
  const time = value ? new Date(value).getTime() : 0;
  return Number.isNaN(time) ? 0 : time;
}

// Merges raw $geoNear results (docs carrying `_dist`) into one list: each offer
// once at its smallest distance, ordered by distance, then publishedAt
// (newest first), then id; skip and limit are applied afterwards.
function mergeByNearestDistance(lists, skip, limit) {
  const nearest = new Map();
  for (const list of lists) {
    for (const doc of list) {
      const known = nearest.get(doc.id);
      if (!known || doc._dist < known._dist) {
        nearest.set(doc.id, doc);
      }
    }
  }
  return [...nearest.values()]
    .sort(
      (a, b) =>
        a._dist - b._dist ||
        timeOf(b.publishedAt) - timeOf(a.publishedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(skip, skip + limit);
}

class OfferManager {
  static async getOffersByCompany(tenantId, companyId) {
    const raw = await OfferModel.find({ tenantId, companyId }).sort({
      created: -1,
    });
    return raw.map((doc) => doc.toEntity());
  }

  static async getOffer(tenantId, id) {
    const raw = await OfferModel.findOne({ tenantId, id });
    if (!raw) {
      return null;
    }
    return raw.toEntity();
  }

  static async getOffersByIds(tenantId, ids) {
    if (!Array.isArray(ids) || ids.length === 0) {
      return [];
    }
    const raw = await OfferModel.find({ tenantId, id: { $in: ids } });
    return raw.map((doc) => doc.toEntity());
  }

  static async storeOffer(offer, upsert = true) {
    const entity = offer instanceof Offer ? offer : new Offer(offer);
    entity.validate();
    // pass a copy: Mongoose mutates the update object with $setOnInsert on upsert
    await OfferModel.updateOne(
      { id: entity.id, tenantId: entity.tenantId },
      { ...entity },
      { upsert, runValidators: true },
    );
    return entity;
  }

  static async removeOffer(tenantId, id) {
    await OfferModel.deleteOne({ tenantId, id });
  }

  static async incrementViews(tenantId, id) {
    await OfferModel.updateOne({ tenantId, id }, { $inc: { views: 1 } });
  }

  static async countByBranch(tenantId, companyId, branchId) {
    // main location or one of the additional locations
    return OfferModel.countDocuments({
      tenantId,
      companyId,
      $or: [{ branchId }, { "additionalLocations.branchId": branchId }],
    });
  }

  // Rewrites the stored location copy on all offers of one location
  // (branchId "" = head office), in the main location and in additional
  // locations. Returns the number of modified offers (main + additional;
  // an offer using the site twice counts twice).
  static async updateLocationSnapshots(
    tenantId,
    companyId,
    branchId,
    snapshot,
  ) {
    const { city, postalCode, districtId, location } = snapshot;
    // Head-office offers may have a missing or null branchId ($in with null
    // matches both).
    const result = await OfferModel.updateMany(
      {
        tenantId,
        companyId,
        branchId: branchId === "" ? { $in: ["", null] } : branchId,
      },
      { $set: { city, postalCode, districtId, location } },
    );
    // Only offers that already hold an entry for this site match; offers
    // without the field are not touched. Only elements of this site change.
    const additional = await OfferModel.updateMany(
      { tenantId, companyId, "additionalLocations.branchId": branchId },
      {
        $set: {
          "additionalLocations.$[l].city": city,
          "additionalLocations.$[l].postalCode": postalCode,
          "additionalLocations.$[l].districtId": districtId,
          "additionalLocations.$[l].location": location,
        },
      },
      { arrayFilters: [{ "l.branchId": branchId }] },
    );
    return result.modifiedCount + additional.modifiedCount;
  }

  static async listForModeration(tenantId, filters = {}) {
    const query = {
      tenantId,
      status: { $in: ["In Prüfung", "Online", "Archiv"] },
    };
    if (
      filters.status &&
      ["In Prüfung", "Online", "Archiv"].includes(filters.status)
    ) {
      query.status = filters.status;
    }
    if (filters.industryId) {
      query.industryId = filters.industryId;
    }
    if (filters.q) {
      query.title = { $regex: escapeRegex(filters.q), $options: "i" };
    }
    if (filters.missingType === true) {
      query.internshipTypeId = { $in: ["", null] };
    }
    // opt-in pagination: with `limit` → page + total, else the full list
    if (Number.isFinite(filters.limit) && filters.limit > 0) {
      const total = await OfferModel.countDocuments(query);
      const raw = await OfferModel.find(query)
        .sort(moderationSortSpec(filters))
        .skip(filters.offset || 0)
        .limit(filters.limit);
      return { items: raw.map((doc) => doc.toEntity()), total };
    }
    const raw = await OfferModel.find(query).sort({ created: -1 });
    return raw.map((doc) => doc.toEntity());
  }

  static async searchOnline(tenantId, filters = {}) {
    const query = { tenantId, status: "Online" };

    if (filters.industryId) {
      query.industryId = filters.industryId;
    }
    if (filters.internshipTypeId) {
      query.internshipTypeId = filters.internshipTypeId;
    }
    if (filters.companyId) {
      query.companyId = filters.companyId;
    } else if (Array.isArray(filters.companyIds)) {
      query.companyId = { $in: filters.companyIds };
    }

    // district and city match the main location or any additional location
    const and = [];
    if (filters.districtId) {
      and.push({
        $or: [
          { districtId: filters.districtId },
          { "additionalLocations.districtId": filters.districtId },
        ],
      });
    }
    if (filters.city) {
      and.push({
        $or: [
          { city: filters.city },
          { "additionalLocations.city": filters.city },
        ],
      });
    }
    if (filters.q) {
      const term = { $regex: escapeRegex(filters.q), $options: "i" };
      and.push({
        $or: [
          { title: term },
          { requirements: term },
          { additionalInfo: term },
        ],
      });
    }
    if (filters.minAge !== undefined && filters.minAge !== null) {
      and.push({
        $or: [{ minAge: null }, { minAge: { $lte: filters.minAge } }],
      });
    }
    if (
      Array.isArray(filters.excludeCompanyIds) &&
      filters.excludeCompanyIds.length > 0
    ) {
      and.push({ companyId: { $nin: filters.excludeCompanyIds } });
    }
    if (and.length > 0) {
      query.$and = and;
    }

    const hasGeo =
      filters.lat !== undefined &&
      filters.lat !== null &&
      filters.lng !== undefined &&
      filters.lng !== null &&
      filters.radiusMeters;

    const limit = Math.min(
      Math.max(Number(filters.limit) || DEFAULT_SEARCH_LIMIT, 1),
      MAX_SEARCH_LIMIT,
    );
    const skip = Math.max(Number(filters.offset) || 0, 0);

    if (hasGeo) {
      return OfferManager.searchOnlineByDistance(query, filters, skip, limit);
    }

    const raw = await OfferModel.find(query)
      .sort({
        publishedAt: -1,
        created: -1,
      })
      .limit(limit)
      .skip(skip);
    return raw.map((doc) => doc.toEntity());
  }

  // Radius search over the main and all additional locations.
  //
  // MongoDB allows exactly one $geoNear per pipeline (and it must be the first
  // stage), so the main location and the additional locations are queried by
  // two separate pipelines and merged here: one entry per offer at its nearer
  // distance, then skip/limit. Each pipeline fetches at most skip + limit
  // offers (capped at MAX_GEO_WINDOW), so memory is bounded by two windows;
  // offers beyond that window are not reachable by paging.
  static async searchOnlineByDistance(query, filters, skip, limit) {
    const window = Math.min(skip + limit, MAX_GEO_WINDOW);
    const near = {
      type: "Point",
      coordinates: [filters.lng, filters.lat],
    };
    const [mainKey, additionalKey] = GEO_KEYS;
    const run = (key) =>
      OfferModel.aggregate(
        OfferManager.buildGeoPipeline(key, near, filters, query, window),
      );
    // A failing additional-locations pipeline (e.g. its 2dsphere index is
    // missing or still building) must not break the radius search: fall back
    // to the main locations. A failing main pipeline still propagates.
    const [main, additional] = await Promise.all([
      run(mainKey),
      run(additionalKey).catch((error) => {
        logger.error(
          "Radius search continues with main locations only: additional-locations pipeline failed",
          { tenantId: query && query.tenantId, error: error && error.message },
        );
        return [];
      }),
    ]);
    return mergeByNearestDistance([main, additional], skip, limit).map((doc) =>
      OfferModel.hydrate(doc).toEntity(),
    );
  }

  static buildGeoPipeline(key, near, filters, query, window) {
    return [
      {
        $geoNear: {
          near,
          key,
          distanceField: "_dist",
          maxDistance: filters.radiusMeters,
          spherical: true,
          query,
        },
      },
      { $sort: { _dist: 1, publishedAt: -1, id: 1 } },
      { $limit: window },
    ];
  }

  // Online offers per company → Map<companyId, count>
  static async countOnlineByCompany(tenantId) {
    const rows = await OfferModel.aggregate([
      { $match: { tenantId, status: "Online" } },
      { $group: { _id: "$companyId", count: { $sum: 1 } } },
    ]);
    return new Map(rows.map((row) => [row._id, row.count]));
  }

  static async countByField(tenantId, field, value) {
    return OfferModel.countDocuments({ tenantId, [field]: value });
  }
}

module.exports = OfferManager;
module.exports.mergeByNearestDistance = mergeByNearestDistance;
