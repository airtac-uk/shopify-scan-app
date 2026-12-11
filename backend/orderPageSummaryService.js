const TIME_ZONE = 'Europe/London';
const dayFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function londonParts(date) {
  return Object.fromEntries(dayFormatter.formatToParts(date)
    .filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

function londonMidnight(year, month, day) {
  const target = Date.UTC(year, month - 1, day);
  let instant = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = londonParts(new Date(instant));
    const local = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    instant += target - local;
  }
  return new Date(instant).toISOString();
}

function getOrderSummaryDay(now = new Date()) {
  const { year, month, day } = londonParts(now);
  const nextDay = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    timeZone: TIME_ZONE,
    start: londonMidnight(year, month, day),
    end: londonMidnight(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate()),
  };
}

function createOrderSummaryStore(db) {
  // The older wholesale marker deliberately stores only the first build on an order.
  // Keep that marker and record individual units separately, including their builder.
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_build_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shop TEXT NOT NULL,
      barcode TEXT NOT NULL,
      itemKey TEXT,
      unitNumber INTEGER,
      staff TEXT,
      createdAt TEXT NOT NULL,
      reversedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_order_build_units_shop_date
      ON order_build_units (shop, createdAt);
    CREATE INDEX IF NOT EXISTS idx_order_build_units_shop_item
      ON order_build_units (shop, barcode, itemKey, reversedAt);
  `);

  return {
    recordUnit({ shop, barcode, itemKey = null, unitNumber = null, staff = null, createdAt = new Date().toISOString() }) {
      db.prepare(`
        INSERT INTO order_build_units (shop, barcode, itemKey, unitNumber, staff, createdAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(shop, barcode, itemKey || null, unitNumber, staff ? String(staff).trim() : null, createdAt);
    },

    undoUnit({ shop, barcode, itemKey, unitNumber, now = new Date().toISOString() }) {
      // Undo explicitly, rather than inferring an undo from a delayed progress save.
      // A save can arrive while the next unit is already being built.
      return db.prepare(`
        UPDATE order_build_units SET reversedAt = ? WHERE id = (
          SELECT id FROM order_build_units
          WHERE shop = ? AND barcode = ? AND itemKey = ? AND unitNumber = ? AND reversedAt IS NULL
          ORDER BY id DESC LIMIT 1
        )
      `).run(now, shop, barcode, itemKey, unitNumber).changes > 0;
    },

    getSummary({ shop, staff, now = new Date() }) {
      const day = getOrderSummaryDay(now);
      const builds = db.prepare(`
        WITH builds AS (
          SELECT staff, 0 AS legacy FROM order_build_units
          WHERE shop = @shop AND createdAt >= @start AND createdAt < @end AND reversedAt IS NULL
          UNION ALL
          SELECT staff, 1 AS legacy FROM wholesale_build_events AS old
          WHERE shop = @shop AND createdAt >= @start AND createdAt < @end
            AND NOT EXISTS (
              SELECT 1 FROM order_build_units AS unit
              WHERE unit.shop = old.shop AND unit.barcode = old.barcode AND unit.createdAt = old.createdAt
            )
        )
        SELECT COUNT(*) AS teamToday,
          COALESCE(SUM(CASE WHEN LOWER(TRIM(staff)) = LOWER(@staff) THEN 1 ELSE 0 END), 0) AS personalToday,
          COALESCE(SUM(legacy), 0) AS teamLegacyOrders,
          COALESCE(SUM(CASE WHEN LOWER(TRIM(staff)) = LOWER(@staff) THEN legacy ELSE 0 END), 0) AS personalLegacyOrders
        FROM builds
      `).get({ shop, staff: String(staff || '').trim(), start: day.start, end: day.end });

      const qc = db.prepare(`
        SELECT
          COUNT(DISTINCT CASE WHEN stageKey IN ('passed_qc', 'rebuild') THEN orderId END) AS checkedToday,
          COUNT(DISTINCT CASE WHEN stageKey = 'quality_check' THEN orderId END) AS waitingQcToday
        FROM order_tracker_events
        WHERE shop = ? AND stageKey IN ('quality_check', 'passed_qc', 'rebuild') AND createdAt >= ? AND createdAt < ?
      `).get(shop, day.start, day.end);

      const trackers = db.prepare(`
        SELECT orderId, currentStageKey, currentStageIsTerminal, workflowStatus, updatedAt
        FROM order_trackers WHERE shop = ?
      `).all(shop);

      return { day, builds, qc, trackers };
    },
  };
}

// Read actual fulfillment dates: an old shipped order edited today isn't a shipment today.
// https://shopify.dev/docs/api/admin-graphql/latest/queries/orders
// https://shopify.dev/docs/api/admin-graphql/latest/objects/Fulfillment
const ORDER_SUMMARY_QUERY = `
  query getOrderPageSummaryOrders($query: String!, $after: String) {
    orders(first: 100, after: $after, query: $query, sortKey: UPDATED_AT) {
      nodes {
        id
        tags
        updatedAt
        cancelledAt
        displayFulfillmentStatus
        fulfillments(first: 100) { createdAt status }
      }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

function createOrderSummaryLoader({ cacheMs = 20000 } = {}) {
  const cache = new Map();
  const revisions = new Map();
  return {
    invalidate(shop) {
      revisions.set(shop, (revisions.get(shop) || 0) + 1);
      cache.delete(shop);
    },

    async load({ shop, client, day }) {
      const revision = revisions.get(shop) || 0;
      const existing = cache.get(shop);
      if (existing?.date === day.date && (existing.pending || Date.now() < existing.expiresAt)) {
        return existing.promise;
      }

      const entry = { date: day.date, pending: true, expiresAt: 0 };
      entry.promise = (async () => {
        const orders = new Map();
        const query = `status:any (((tag:waiting_qc OR tag:packaged) -fulfillment_status:fulfilled -status:cancelled) OR (updated_at:>='${day.start}' (fulfillment_status:shipped OR fulfillment_status:partial)))`;
        let after = null;
        do {
          const result = await client.graphql(ORDER_SUMMARY_QUERY, { variables: { query, after } });
          const connection = result.data?.orders;
          if (!connection?.nodes || result.errors?.length) throw new Error('Order summary unavailable');
          connection.nodes.forEach((order) => orders.set(order.id, order));
          const next = connection.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
          if (connection.pageInfo?.hasNextPage && (!next || next === after)) {
            throw new Error('Order summary pagination did not advance');
          }
          after = next;
        } while (after);
        return [...orders.values()];
      })();
      cache.set(shop, entry);
      try {
        const orders = await entry.promise;
        entry.pending = false;
        entry.expiresAt = Date.now() + cacheMs;
        // An action during this fetch must not put the older result back into the cache.
        if (revision !== (revisions.get(shop) || 0) && cache.get(shop) === entry) cache.delete(shop);
        return orders;
      } catch (error) {
        if (cache.get(shop) === entry) cache.delete(shop);
        throw error;
      }
    },
  };
}

function mergeOrderPageSummary({ day, builds, qc, trackers }, orders, now = new Date()) {
  const stages = new Map();
  const localById = new Map(trackers.map((tracker) => [tracker.orderId, tracker]));
  const closedStatuses = new Set(['FULFILLED', 'CANCELLED', 'RESTOCKED']);
  trackers.forEach((tracker) => {
    if (!tracker.currentStageIsTerminal && !closedStatuses.has(tracker.workflowStatus)) {
      stages.set(tracker.orderId, tracker.currentStageKey);
    }
  });
  let shippedToday = 0;
  orders.forEach((order) => {
    const tracker = localById.get(order.id);
    const closed = Boolean(order.cancelledAt) || closedStatuses.has(order.displayFulfillmentStatus);
    // Local actions can reach the database before Shopify's search index catches up.
    const localIsNewer = tracker && Date.parse(tracker.updatedAt) > Date.parse(order.updatedAt);
    if (closed || !localIsNewer) {
      stages.delete(order.id);
      if (!closed) {
        const tags = (order.tags || []).map((tag) => String(tag).toLowerCase());
        if (tags.includes('waiting_qc')) stages.set(order.id, 'quality_check');
        else if (tags.includes('packaged')) stages.set(order.id, 'packaged');
      }
    }
    if ((order.fulfillments || []).some((fulfillment) => (
      fulfillment.status === 'SUCCESS'
      && Date.parse(fulfillment.createdAt) >= Date.parse(day.start)
      && Date.parse(fulfillment.createdAt) < Date.parse(day.end)
    ))) shippedToday += 1;
  });

  return {
    generatedAt: now.toISOString(), day, builds,
    orders: {
      awaitingQc: [...stages.values()].filter((stage) => stage === 'quality_check').length,
      waitingQcToday: qc.waitingQcToday,
      qcdToday: qc.checkedToday,
      awaitingShipping: [...stages.values()].filter((stage) => stage === 'packaged').length,
      shippedToday,
    },
  };
}

module.exports = {
  getOrderSummaryDay, createOrderSummaryStore, createOrderSummaryLoader, mergeOrderPageSummary,
  ORDER_SUMMARY_QUERY,
};
