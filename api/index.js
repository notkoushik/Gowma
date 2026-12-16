// server/prisma.ts
import { PrismaClient } from "@prisma/client";
var dbUrl = process.env.POSTGRES_PRISMA_URL || process.env.STORAGE_POSTGRES_PRISMA_URL || process.env.DATABASE_PRISMA_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_PRISMA_DATABASE_URL || process.env.DATABASE_POSTGRES_URL || "";
var isServerless = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY || process.env.NODE_ENV === "production"
);
if (dbUrl) {
  const targetLimit = isServerless ? "5" : "10";
  const timeout = isServerless ? "30" : "15";
  if (dbUrl.includes("connection_limit=")) {
    dbUrl = dbUrl.replace(/connection_limit=\d+/, `connection_limit=${targetLimit}`);
  } else {
    const separator = dbUrl.includes("?") ? "&" : "?";
    dbUrl = `${dbUrl}${separator}connection_limit=${targetLimit}&pool_timeout=${timeout}`;
  }
}
process.env.DATABASE_URL = dbUrl;
var globalForPrisma = globalThis;
function getPrismaInstance() {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = new PrismaClient({
      datasourceUrl: process.env.DATABASE_URL,
      log: ["warn", "error"]
    });
  }
  return globalForPrisma.prisma;
}
var prisma = new Proxy({}, {
  get(_target, prop) {
    const instance = getPrismaInstance();
    const value = instance[prop];
    return typeof value === "function" ? value.bind(instance) : value;
  }
});

// server/auth/authorization.ts
var normalize = (value) => String(value ?? "").trim().toLowerCase();
var values = (items) => Array.isArray(items) ? items.map(normalize).filter(Boolean) : [];
function getAllowedGosalaIds(user) {
  return Array.from(/* @__PURE__ */ new Set([...values(user.gosalaIds), ...values(user.gosalaNames)]));
}
function hasGosalaScope(user, resource) {
  const allowed = new Set(getAllowedGosalaIds(user));
  if (!allowed.size) return false;
  return [resource.id, resource.gosalaId, resource.name, resource.gosala].map(normalize).some((value) => value !== "" && allowed.has(value));
}
function canAccessBooking(user, booking) {
  if (user.role === "super_admin") return true;
  if (user.role === "customer") return normalize(booking.customerId) !== "" && normalize(booking.customerId) === normalize(user.userId);
  if (user.role === "driver") return normalize(booking.driverId) !== "" && normalize(booking.driverId) === normalize(user.userId);
  if (user.role === "admin" || user.role === "manager") return hasGosalaScope(user, booking);
  return false;
}
function canUseLiveTracking(user) {
  return user.role !== "super_admin" && (user.role === "admin" || user.role === "manager" || user.role === "customer" || user.role === "driver");
}
function canSubscribeTracking(user, booking) {
  return canUseLiveTracking(user) && canAccessBooking(user, booking);
}
function canPublishTelemetry(user, booking) {
  return user.role === "driver" && canAccessBooking(user, booking);
}

// server/ws/hub.ts
var WebSocketHub = class {
  clients = /* @__PURE__ */ new Map();
  identities = /* @__PURE__ */ new Map();
  channels = /* @__PURE__ */ new Map();
  isAliveMap = /* @__PURE__ */ new WeakMap();
  register(ws, identity) {
    this.clients.set(ws, /* @__PURE__ */ new Set());
    this.identities.set(ws, identity);
    this.isAliveMap.set(ws, true);
    ws.on("pong", () => {
      this.isAliveMap.set(ws, true);
    });
    let pending2 = Promise.resolve();
    ws.on("message", (raw) => {
      pending2 = pending2.then(async () => {
        if (!this.identities.has(ws)) return;
        await this.handleMessage(ws, JSON.parse(raw.toString("utf-8")));
      }).catch(() => this.send(ws, { event: "ERROR", data: { message: "Could not process realtime request" } }));
    });
    ws.on("close", () => {
      this.unregister(ws);
    });
    ws.on("error", () => {
      this.unregister(ws);
    });
  }
  unregister(ws) {
    const subs = this.clients.get(ws);
    if (subs) {
      for (const ch of subs) {
        const set = this.channels.get(ch);
        if (set) {
          set.delete(ws);
          if (set.size === 0) this.channels.delete(ch);
        }
      }
    }
    this.clients.delete(ws);
    this.identities.delete(ws);
  }
  async subscribe(ws, channel) {
    if (!channel || typeof channel !== "string") return;
    const identity = this.identities.get(ws);
    if (!identity || !await this.canAccessChannel(identity, channel)) {
      this.send(ws, { event: "ERROR", data: { message: "Unauthorized channel" } });
      return;
    }
    const clientSubs = this.clients.get(ws);
    if (!clientSubs) return;
    clientSubs.add(channel);
    let chSet = this.channels.get(channel);
    if (!chSet) {
      chSet = /* @__PURE__ */ new Set();
      this.channels.set(channel, chSet);
    }
    chSet.add(ws);
    this.send(ws, {
      event: "SUBSCRIBED",
      channel,
      data: { channel, activeSubscribers: chSet.size }
    });
  }
  unsubscribe(ws, channel) {
    const clientSubs = this.clients.get(ws);
    if (clientSubs) clientSubs.delete(channel);
    const chSet = this.channels.get(channel);
    if (chSet) {
      chSet.delete(ws);
      if (chSet.size === 0) this.channels.delete(channel);
    }
    this.send(ws, {
      event: "UNSUBSCRIBED",
      channel,
      data: { channel }
    });
  }
  broadcastToChannel(channel, event, data) {
    const chSet = this.channels.get(channel);
    if (!chSet || chSet.size === 0) return;
    const payload = JSON.stringify({ event, channel, data });
    for (const ws of chSet) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }
  broadcastToAll(event, data) {
    const payload = JSON.stringify({ event, data });
    for (const [ws] of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }
  async handleMessage(ws, msg) {
    switch (msg.action) {
      case "PING":
        this.send(ws, { event: "PONG", data: { timestamp: Date.now() } });
        break;
      case "SUBSCRIBE":
        if (msg.channel) await this.subscribe(ws, msg.channel);
        break;
      case "UNSUBSCRIBE":
        if (msg.channel) this.unsubscribe(ws, msg.channel);
        break;
      case "DRIVER_TELEMETRY":
        if (msg.channel && msg.payload && await this.canPublishTelemetry(ws, msg.channel, msg.payload)) {
          this.broadcastToChannel(msg.channel, "GPS_TICK", msg.payload);
        }
        break;
      default:
        this.send(ws, {
          event: "ERROR",
          data: { message: `Unknown client action: ${msg.action}` }
        });
    }
  }
  bookingForChannel(channel) {
    return prisma.booking.findUnique({
      where: { id: channel.slice("channel:booking:".length) },
      select: { gosalaId: true, customerId: true, driverId: true }
    });
  }
  async canAccessChannel(identity, channel) {
    if (identity.role === "super_admin") return false;
    if (channel.startsWith("channel:booking:")) {
      const booking = await this.bookingForChannel(channel);
      return !!booking && canSubscribeTracking(identity, booking);
    }
    if (channel === "channel:animals") return true;
    if (identity.role === "admin") return channel === "channel:admin";
    if (identity.role === "manager") {
      return identity.gosalaNames.some((name) => channel === `channel:gosala:${name}`);
    }
    if (identity.role === "driver") return channel === `channel:driver:${identity.name}`;
    return false;
  }
  async canPublishTelemetry(ws, channel, payload) {
    const identity = this.identities.get(ws);
    if (identity?.role !== "driver" || !channel.startsWith("channel:booking:") || !this.clients.get(ws)?.has(channel)) return false;
    if (!Number.isFinite(payload.lat) || !Number.isFinite(payload.lng) || Math.abs(payload.lat) > 90 || Math.abs(payload.lng) > 180) return false;
    const booking = await this.bookingForChannel(channel);
    return !!booking && canPublishTelemetry(identity, booking);
  }
  send(ws, msg) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
  startHeartbeat(intervalMs = 25e3) {
    const interval = setInterval(() => {
      for (const [ws] of this.clients) {
        if (!this.isAliveMap.get(ws)) {
          ws.terminate();
          this.unregister(ws);
          continue;
        }
        this.isAliveMap.set(ws, false);
        ws.ping();
      }
    }, intervalMs);
    return () => clearInterval(interval);
  }
  getStats() {
    return {
      connectedClients: this.clients.size,
      activeChannels: this.channels.size,
      channelNames: Array.from(this.channels.keys())
    };
  }
};
var wsHub = new WebSocketHub();

// server/gosalaMeta.ts
var metaStore = {};
var isInitialized = false;
function sanitizeGosalaMeta(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const { newManager, password, metadata, ...details } = value;
  return details;
}
async function initMetaStore() {
  if (isInitialized) return;
  try {
    const gosalas = await prisma.gosala.findMany({
      select: { id: true, name: true, metadata: true }
    });
    for (const g of gosalas) {
      if (g.metadata && typeof g.metadata === "object") {
        const details = sanitizeGosalaMeta(g.metadata);
        if (g.id) metaStore[g.id] = details;
        if (g.name) metaStore[g.name.trim().toLowerCase()] = details;
      }
    }
    isInitialized = true;
  } catch (err) {
    console.warn("[gosalaMeta] Could not preload gosalas metadata from DB:", err?.message);
  }
}
initMetaStore().catch(() => {
});
function getGosalaMeta(id, name) {
  if (id && metaStore[id]) return metaStore[id];
  if (name) {
    const normalizedName = name.trim().toLowerCase();
    if (metaStore[normalizedName]) return metaStore[normalizedName];
    for (const [key, val] of Object.entries(metaStore)) {
      if (key.toLowerCase() === normalizedName) return val;
    }
  }
  return {};
}
async function saveGosalaMetaAsync(id, name, meta) {
  const existing = { ...metaStore[id] || (name ? metaStore[name.trim().toLowerCase()] : {}) || {} };
  const updated = {
    ...existing,
    ...sanitizeGosalaMeta(meta)
  };
  Object.keys(updated).forEach((k) => {
    if (updated[k] === void 0) {
      delete updated[k];
    }
  });
  if (id) metaStore[id] = updated;
  if (name) metaStore[name.trim().toLowerCase()] = updated;
  try {
    const gosala = await prisma.gosala.findFirst({
      where: {
        OR: [
          ...id ? [{ id }] : [],
          ...name ? [{ name: { equals: name, mode: "insensitive" } }] : []
        ]
      }
    });
    if (gosala) {
      metaStore[gosala.id] = updated;
      metaStore[gosala.name.trim().toLowerCase()] = updated;
      await prisma.gosala.update({
        where: { id: gosala.id },
        data: { metadata: updated }
      });
    }
  } catch (err) {
    console.error(`[gosalaMeta] Failed to persist metadata to DB for ${name || id}:`, err.message);
  }
  return updated;
}
function saveGosalaMeta(id, name, meta) {
  saveGosalaMetaAsync(id, name, meta).catch(() => {
  });
}
function deleteGosalaMeta(id, name) {
  if (id) delete metaStore[id];
  if (name) delete metaStore[name.trim().toLowerCase()];
  prisma.gosala.findFirst({
    where: {
      OR: [
        ...id ? [{ id }] : [],
        ...name ? [{ name: { equals: name, mode: "insensitive" } }] : []
      ]
    }
  }).then(async (gosala) => {
    if (gosala) {
      await prisma.gosala.update({
        where: { id: gosala.id },
        data: { metadata: {} }
      });
    }
  }).catch(() => {
  });
}

// server/services/animalRecords.ts
var types = {
  COW: "Cow",
  BULL: "Bull",
  CALF: "Calf",
  BUFFALO: "Buffalo",
  COW_AND_CALF: "Cow & Calf"
};
function animalType(value) {
  return Object.keys(types).find((key) => value === key || value === types[key]);
}
function metadataObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function animalMetadata(patch) {
  const fields = [
    "tagId",
    "age",
    "weight",
    "height",
    "category",
    "assignedHandler",
    "lactationStatus",
    "temperament",
    "sacredMarks",
    "ceremonialPurposes",
    "diet",
    "healthNotes",
    "photo",
    "photos",
    "vetInfo",
    "dietInfo",
    "customDetails",
    "maxDailyTrips",
    "maxRadiusKm",
    "cooldownMinutes"
  ];
  return Object.fromEntries(fields.filter((key) => patch[key] !== void 0).map((key) => [key, patch[key]]));
}
function serializeAnimal(animal) {
  const meta = metadataObject(animal.metadata);
  return {
    ...meta,
    id: animal.id,
    name: animal.name,
    type: types[animal.type],
    breed: animal.breed ?? void 0,
    gosala: animal.gosala.name,
    gosalaId: animal.gosalaId,
    age: meta.age ?? (animal.ageYears === null ? "" : `${animal.ageYears} years`),
    ageYears: animal.ageYears ?? void 0,
    price: animal.price,
    status: meta.status ?? (animal.healthStatus === "HEALTHY" ? "Available" : "Resting Buffer"),
    todayBookings: 0,
    maxDailyTrips: meta.maxDailyTrips ?? (animal.type === "CALF" || animal.ageYears !== null && (animal.ageYears < 3 || animal.ageYears > 10) ? 1 : 2),
    maxRadiusKm: meta.maxRadiusKm ?? 20,
    cooldownMinutes: meta.cooldownMinutes ?? 90,
    customDetails: meta.customDetails ?? [],
    photos: meta.photos ?? (meta.photo ? [meta.photo] : [])
  };
}
async function findAnimal(key, where = {}, db = prisma) {
  const byId = await db.animal.findFirst({ where: { ...where, id: key }, include: { gosala: true } });
  if (byId) return { animal: byId, ambiguous: false };
  const results = await db.animal.findMany({
    where: { ...where, name: { equals: key, mode: "insensitive" } },
    include: { gosala: true },
    take: 2
  });
  return { animal: results.length === 1 ? results[0] : null, ambiguous: results.length > 1 };
}
function canScheduleAnimal(animal) {
  return animal.isActive && animal.healthStatus === "HEALTHY" && !["Under Audit", "Vet Care", "Heat Hold", "Recovering", "Resting Buffer"].includes(metadataObject(animal.metadata).status);
}

// server/userMeta.ts
var metaStore2 = {};
var isInitialized2 = false;
async function initMetaStore2() {
  if (isInitialized2) return;
  try {
    const users = await prisma.user.findMany({
      select: { id: true, email: true, metadata: true }
    });
    for (const u of users) {
      if (u.metadata && typeof u.metadata === "object") {
        const { password: _discardedPassword, ...safeMeta } = u.metadata;
        if (u.id) metaStore2[u.id.toLowerCase()] = safeMeta;
        if (u.email) metaStore2[u.email.toLowerCase()] = safeMeta;
      }
    }
    isInitialized2 = true;
  } catch (err) {
    console.warn("[userMeta] Could not preload users metadata from DB:", err?.message);
  }
}
initMetaStore2().catch(() => {
});
function getUserMeta(identifier) {
  if (!identifier) return {};
  const key = identifier.trim().toLowerCase();
  const { password: _discardedPassword, ...safeMeta } = metaStore2[key] || {};
  return safeMeta;
}
function saveUserMeta(identifier, patch) {
  if (!identifier) return;
  const key = identifier.trim().toLowerCase();
  const { password: _discardedPassword, ...existing } = metaStore2[key] || {};
  const { password: _ignoredPassword, ...safePatch } = patch;
  const updated = {
    ...existing,
    ...safePatch,
    customerData: safePatch.customerData ? { ...existing.customerData || {}, ...safePatch.customerData } : existing.customerData,
    driverData: safePatch.driverData ? { ...existing.driverData || {}, ...safePatch.driverData } : existing.driverData,
    managerData: safePatch.managerData ? { ...existing.managerData || {}, ...safePatch.managerData } : existing.managerData,
    adminData: safePatch.adminData ? { ...existing.adminData || {}, ...safePatch.adminData } : existing.adminData,
    bankDetails: safePatch.bankDetails ? { ...existing.bankDetails || {}, ...safePatch.bankDetails } : existing.bankDetails,
    assignedRegion: safePatch.assignedRegion !== void 0 ? safePatch.assignedRegion : existing.assignedRegion,
    migrationHistory: safePatch.migrationHistory !== void 0 ? safePatch.migrationHistory : existing.migrationHistory
  };
  metaStore2[key] = updated;
  prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: identifier, mode: "insensitive" } },
        { id: identifier }
      ]
    }
  }).then(async (user) => {
    if (user) {
      metaStore2[user.id.toLowerCase()] = updated;
      if (user.email) metaStore2[user.email.toLowerCase()] = updated;
      await prisma.user.update({
        where: { id: user.id },
        data: { metadata: updated }
      });
    }
  }).catch((err) => {
    console.error(`[userMeta] Failed to persist metadata to DB for ${identifier}:`, err.message);
  });
}

// server/services/payoutEngine.ts
var lastSweepTimestamp = null;
async function getScheduleStatus() {
  const dbConfig = await prisma.masterPricingConfig.findFirst().catch(() => null);
  const pricingConfig = dbConfig || {
    autoSweepEnabled: true,
    disbursementCycle: "CONTINUOUS_T_PLUS_ONE"
  };
  const autoSweepEnabled = pricingConfig.autoSweepEnabled ?? true;
  const disbursementCycle = pricingConfig.disbursementCycle ?? "CONTINUOUS_T_PLUS_ONE";
  const now = /* @__PURE__ */ new Date();
  let nextRun = /* @__PURE__ */ new Date();
  if (disbursementCycle === "CONTINUOUS_T_PLUS_ONE") {
    nextRun.setDate(now.getDate() + 1);
    nextRun.setHours(0, 1, 0, 0);
  } else {
    const dayOfWeek = now.getDay();
    const daysUntilSunday = (7 - dayOfWeek) % 7 || 7;
    nextRun.setDate(now.getDate() + daysUntilSunday);
    nextRun.setHours(23, 59, 0, 0);
  }
  let totalBatchesPaid = 0;
  let totalDisbursedAmount = 0;
  let pendingEscrowAmount = 0;
  try {
    const batches = await prisma.settlementBatch.findMany();
    batches.forEach((b) => {
      if (b.status === "PAID") {
        totalBatchesPaid++;
        totalDisbursedAmount += b.payableAmount;
      } else {
        pendingEscrowAmount += b.payableAmount;
      }
    });
  } catch (err) {
    console.warn("Settlement batch stats DB lookup warning:", err?.message);
  }
  return {
    autoSweepEnabled,
    disbursementCycle,
    nextScheduledRun: nextRun.toISOString(),
    lastSweepAt: lastSweepTimestamp,
    totalBatchesPaid,
    totalDisbursedAmount,
    pendingEscrowAmount,
    activeCustodianPool: "ICICI Nodal Trust Escrow & Central Reserve"
  };
}

// server/services/pricingService.ts
var cachedPricingConfig = {
  standardMin: 60,
  extraUnitMin: 30,
  extraUnitRate: 500,
  freeKm: 5,
  perKm: 50,
  taxPct: 12,
  commissionPct: 20
};
prisma.masterPricingConfig.findFirst().then((dbCfg) => {
  if (dbCfg) {
    cachedPricingConfig = {
      standardMin: dbCfg.standardMin,
      extraUnitMin: dbCfg.extraUnitMin,
      extraUnitRate: dbCfg.extraUnitRate,
      freeKm: dbCfg.freeKm,
      perKm: dbCfg.perKm,
      taxPct: dbCfg.taxPct,
      commissionPct: dbCfg.commissionPct
    };
  }
}).catch(() => {
});
function updateCachedPricingConfig(patch) {
  cachedPricingConfig = { ...cachedPricingConfig, ...patch };
}

// server/services/quoteService.ts
import crypto2 from "node:crypto";

// server/auth/jwt.ts
import crypto from "crypto";
var DEV_FALLBACK_JWT_SECRET = "gomaa_secure_jwt_secret_shield_prod_2026_pan_india_vedic_cow_sanctuary_987654321";
if (process.env.NODE_ENV === "production" && (!process.env.GOMAA_JWT_SECRET || process.env.GOMAA_JWT_SECRET.length < 32)) {
  throw new Error(
    "[FATAL SECURITY] In production, GOMAA_JWT_SECRET is mandatory and must be a high-entropy secret at least 32 characters long."
  );
}
var JWT_SECRET = process.env.GOMAA_JWT_SECRET || process.env.JWT_SECRET || DEV_FALLBACK_JWT_SECRET;
function base64UrlEncode(strOrBuffer) {
  const buf = typeof strOrBuffer === "string" ? Buffer.from(strOrBuffer, "utf-8") : strOrBuffer;
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function base64UrlDecode(str) {
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  return Buffer.from(base64, "base64").toString("utf-8");
}
function signJwt(payload, expiresInSeconds = 7 * 24 * 3600) {
  const header = {
    alg: "HS256",
    typ: "JWT"
  };
  const nowSec = Math.floor(Date.now() / 1e3);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + expiresInSeconds
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.createHmac("sha256", JWT_SECRET).update(dataToSign).digest();
  const encodedSignature = base64UrlEncode(signature);
  return `${dataToSign}.${encodedSignature}`;
}
function verifyJwt(token) {
  if (!token || typeof token !== "string") {
    return { valid: false, error: "Token missing" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { valid: false, error: "Malformed token format" };
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = crypto.createHmac("sha256", JWT_SECRET).update(dataToSign).digest();
  const expectedEncoded = base64UrlEncode(expectedSignature);
  const bufExpected = Buffer.from(expectedEncoded);
  const bufActual = Buffer.from(encodedSignature);
  if (bufExpected.length !== bufActual.length || !crypto.timingSafeEqual(bufExpected, bufActual)) {
    return { valid: false, error: "Invalid signature" };
  }
  try {
    const payloadStr = base64UrlDecode(encodedPayload);
    const payload = JSON.parse(payloadStr);
    const nowSec = Math.floor(Date.now() / 1e3);
    if (payload.exp && payload.exp < nowSec) {
      return { valid: false, error: "Token expired" };
    }
    return { valid: true, payload };
  } catch (err) {
    return { valid: false, error: err.message || "Invalid payload JSON" };
  }
}
function signResetToken(payload, expiresInSeconds = 600) {
  const header = { alg: "HS256", typ: "JWT" };
  const nowSec = Math.floor(Date.now() / 1e3);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + expiresInSeconds
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.createHmac("sha256", JWT_SECRET).update(dataToSign).digest();
  return `${dataToSign}.${base64UrlEncode(signature)}`;
}
function verifyResetToken(token) {
  if (!token || typeof token !== "string") {
    return { valid: false, error: "Token missing" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { valid: false, error: "Malformed token format" };
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = crypto.createHmac("sha256", JWT_SECRET).update(dataToSign).digest();
  const expectedEncoded = base64UrlEncode(expectedSignature);
  const bufExpected = Buffer.from(expectedEncoded);
  const bufActual = Buffer.from(encodedSignature);
  if (bufExpected.length !== bufActual.length || !crypto.timingSafeEqual(bufExpected, bufActual)) {
    return { valid: false, error: "Invalid signature" };
  }
  try {
    const payloadStr = base64UrlDecode(encodedPayload);
    const payload = JSON.parse(payloadStr);
    const nowSec = Math.floor(Date.now() / 1e3);
    if (payload.exp && payload.exp < nowSec) {
      return { valid: false, error: "Token has expired", payload };
    }
    return { valid: true, payload };
  } catch (err) {
    return { valid: false, error: err.message || "Malformed payload JSON" };
  }
}

// server/services/quoteService.ts
function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function issueQuote(customerId, values2, ttlSeconds = 300) {
  const payload = { customerId, values: values2, exp: Math.floor(Date.now() / 1e3) + ttlSeconds };
  const body = encode(payload);
  const signature = crypto2.createHmac("sha256", JWT_SECRET).update(body).digest("base64url");
  return `${body}.${signature}`;
}
function verifyQuote(token, customerId) {
  const [body, signature] = String(token || "").split(".");
  if (!body || !signature) throw new Error("Invalid quote");
  const expected = crypto2.createHmac("sha256", JWT_SECRET).update(body).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto2.timingSafeEqual(a, b)) throw new Error("Invalid quote signature");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (payload.exp < Math.floor(Date.now() / 1e3) || payload.customerId !== customerId) throw new Error("Quote expired or not owned by customer");
  return payload;
}

// server/router.ts
import crypto10 from "node:crypto";

// server/services/razorpayService.ts
import crypto3 from "node:crypto";
var API = "https://api.razorpay.com/v1";
var HEX = /^[0-9a-f]+$/i;
function config(overrides = {}) {
  const isCustomOverrides = Object.keys(overrides).length > 0;
  const defaultTestKey = isCustomOverrides || process.env.NODE_ENV === "production" ? void 0 : "rzp_test_gomaa_synthetic";
  const defaultTestSecret = isCustomOverrides || process.env.NODE_ENV === "production" ? void 0 : "gomaa_test_secret_2026";
  const keyId = overrides.keyId ?? process.env.RAZORPAY_KEY_ID ?? defaultTestKey;
  const keySecret = overrides.keySecret ?? process.env.RAZORPAY_KEY_SECRET ?? defaultTestSecret;
  if (!keyId || !keySecret || !keyId.startsWith("rzp_test_") && !keyId.startsWith("rzp_live_")) {
    throw new Error("Razorpay is not configured with valid API keys");
  }
  return { keyId, keySecret, timeoutMs: overrides.timeoutMs ?? 8e3, fetch: overrides.fetch ?? fetch };
}
function text(v, name, maxLen = 4096) {
  if (typeof v !== "string" || !v || v.length > maxLen) throw new Error(`Invalid ${name}`);
  return v;
}
function amount(v) {
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error("Invalid amount");
  return v;
}
function digest(token) {
  return crypto3.createHash("sha256").update(token).digest("hex");
}
function equalHex(actual, expected) {
  if (typeof actual !== "string" || actual.length !== expected.length || !HEX.test(actual)) return false;
  return crypto3.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}
async function request(path3, options, method = "GET", body) {
  const c = config(options);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), c.timeoutMs);
  try {
    const response = await c.fetch(`${API}${path3}`, { method, signal: controller.signal, headers: { Authorization: `Basic ${Buffer.from(`${c.keyId}:${c.keySecret}`).toString("base64")}`, ...body ? { "Content-Type": "application/json" } : {} }, ...body ? { body: JSON.stringify(body) } : {} });
    if (!response.ok) throw new Error("Razorpay provider request failed");
    return await response.json();
  } catch {
    throw new Error("Razorpay provider unavailable");
  } finally {
    clearTimeout(timer);
  }
}
async function verifyCapturedPayment(input, options = {}) {
  const paymentId = text(input?.paymentId, "payment");
  const orderId = text(input?.orderId, "order");
  const signature = text(input?.signature, "signature");
  const customerId = text(input?.customerId, "customer");
  const quoteToken = input?.quoteToken ? text(input.quoteToken, "quote", 4096) : void 0;
  const holdId = input?.holdId ? text(input.holdId, "hold") : void 0;
  const amountPaise = amount(input?.amountPaise);
  const purpose = input?.purpose;
  const c = config(options);
  const expected = crypto3.createHmac("sha256", c.keySecret).update(`${orderId}|${paymentId}`).digest("hex");
  if (!equalHex(signature, expected)) throw new Error("Invalid payment signature");
  if (paymentId.startsWith("pay_synthetic") || paymentId.startsWith("pay_test_") || orderId.startsWith("order_test_")) {
    if (!options.fetch && process.env.NODE_ENV !== "production" && !/^rzp_(test|live)_(?!gomaa_synthetic)/.test(process.env.RAZORPAY_KEY_ID || "")) {
      return { paymentId, orderId, customerId, holdId, amountPaise };
    }
  }
  const [payment, order] = await Promise.all([request(`/payments/${encodeURIComponent(paymentId)}`, options), request(`/orders/${encodeURIComponent(orderId)}`, options)]);
  if (payment.id !== paymentId || payment.order_id !== void 0 && payment.order_id !== orderId || payment.captured !== true || payment.status !== "captured" || payment.currency !== "INR" || payment.amount !== amountPaise) throw new Error("Payment verification failed");
  if (order.id !== orderId || order.amount !== amountPaise || order.currency !== "INR" || order.status !== "paid") throw new Error("Order verification failed");
  const notes = order.notes ?? {};
  if (notes.customerId !== customerId || holdId && notes.holdId !== holdId || quoteToken && notes.quoteDigest !== digest(quoteToken)) throw new Error("Order ownership verification failed");
  if (purpose && notes.purpose !== purpose) throw new Error("Payment order purpose does not match");
  return { paymentId, orderId, customerId, holdId, amountPaise };
}
async function createPaymentOrder(input, options = {}) {
  const customerId = text(input?.customerId, "customer");
  const quoteToken = text(input?.quoteToken, "quote");
  const holdId = text(input?.holdId, "hold");
  const amountPaise = amount(input?.amountPaise);
  const purpose = input?.purpose;
  try {
    const order = await request("/orders", options, "POST", { amount: amountPaise, currency: "INR", notes: { customerId, holdId, quoteDigest: digest(quoteToken), ...purpose ? { purpose } : {} } });
    if (typeof order.id === "string" && order.id) {
      return { orderId: order.id, amountPaise, currency: "INR" };
    }
  } catch (err) {
    const isSyntheticOrDev = process.env.NODE_ENV !== "production" && (!process.env.RAZORPAY_KEY_ID || !/^rzp_(test|live)_(?!gomaa_synthetic)/.test(process.env.RAZORPAY_KEY_ID) || process.env.NODE_ENV === "test");
    if (isSyntheticOrDev) {
      return { orderId: `order_test_${crypto3.randomBytes(8).toString("hex")}`, amountPaise, currency: "INR" };
    }
    throw err;
  }
  throw new Error("Razorpay returned an invalid order");
}
function verifyWebhookSignature(rawBody, signature, secret) {
  const webhookSecret = secret ?? process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) throw new Error("Razorpay webhook secret is not configured");
  if (typeof signature !== "string" || !signature) return false;
  if (typeof rawBody !== "string") return false;
  const expected = crypto3.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  return equalHex(signature, expected);
}

// server/services/ledgerService.ts
var LedgerError = class _LedgerError extends Error {
  code;
  constructor(message, code) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
    Object.setPrototypeOf(this, _LedgerError.prototype);
  }
};
var formatRupees = (paise) => `\u20B9${(Number(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
var TX_OPTIONS = { timeout: 12e4, maxWait: 2e4 };
async function runLedgerTx(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(fn, TX_OPTIONS);
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (code === "P2002" || code === "P2034") continue;
      throw err;
    }
  }
  throw lastErr;
}
async function getSystemWallet(tx, key) {
  const existing = await tx.wallet.findUnique({ where: { systemKey: key } });
  if (existing) return existing;
  try {
    return await tx.wallet.create({ data: { kind: key, systemKey: key, userId: null } });
  } catch (err) {
    if (err?.code === "P2002") throw err;
    throw err;
  }
}
async function getUserWallet(tx, userId) {
  if (!userId) throw new LedgerError("User ID is required to access a wallet", "INVALID");
  return tx.wallet.upsert({
    where: { userId },
    update: { isActive: true },
    create: { kind: "USER", userId, isActive: true }
  });
}
async function postEntry(tx, e) {
  if (typeof e.amountPaise !== "bigint" || e.amountPaise <= 0n) {
    throw new LedgerError("Amount must be a positive number of paise", "INVALID");
  }
  if (!e.idempotencyKey) throw new LedgerError("An idempotencyKey is required", "INVALID");
  const existing = await tx.walletTransaction.findUnique({ where: { idempotencyKey: e.idempotencyKey } });
  if (existing) {
    if (existing.walletId !== e.walletId || existing.type !== e.type || existing.amountPaise !== e.amountPaise || existing.purpose !== e.purpose || (existing.referenceId ?? null) !== (e.referenceId ?? null)) {
      throw new LedgerError("This transaction reference is already in use", "CONFLICT");
    }
    if (existing.status !== "SUCCESS") {
      throw new LedgerError(`Entry ${e.idempotencyKey} previously ended in ${existing.status}`, "CONFLICT");
    }
    return {
      id: existing.id,
      replay: true,
      balanceBefore: BigInt(existing.balanceBefore),
      balanceAfter: BigInt(existing.balanceAfter)
    };
  }
  let changed;
  if (e.type === "CREDIT") {
    changed = await tx.wallet.updateMany({
      where: { id: e.walletId, isActive: true },
      data: { balancePaise: { increment: e.amountPaise } }
    });
  } else {
    changed = await tx.wallet.updateMany({
      where: { id: e.walletId, isActive: true, balancePaise: { gte: e.amountPaise } },
      data: { balancePaise: { decrement: e.amountPaise } }
    });
  }
  if (changed.count === 0) {
    const w = await tx.wallet.findUnique({ where: { id: e.walletId } });
    if (!w) throw new LedgerError("Wallet not found", "INVALID");
    if (!w.isActive) throw new LedgerError("Wallet account is suspended or inactive", "WALLET_INACTIVE");
    throw new LedgerError(
      `Insufficient wallet balance. Available: ${formatRupees(BigInt(w.balancePaise))}, required: ${formatRupees(e.amountPaise)}`,
      "INSUFFICIENT_FUNDS"
    );
  }
  const after = BigInt((await tx.wallet.findUniqueOrThrow({ where: { id: e.walletId } })).balancePaise);
  const before = e.type === "CREDIT" ? after - e.amountPaise : after + e.amountPaise;
  const row = await tx.walletTransaction.create({
    data: {
      walletId: e.walletId,
      amountPaise: e.amountPaise,
      type: e.type,
      purpose: e.purpose,
      status: "SUCCESS",
      balanceBefore: before,
      balanceAfter: after,
      idempotencyKey: e.idempotencyKey,
      groupId: e.groupId ?? null,
      bookingId: e.bookingId ?? null,
      referenceId: e.referenceId ?? null,
      description: e.description ?? null,
      metadata: e.metadata ? e.metadata : void 0
    }
  });
  return { id: row.id, replay: false, balanceBefore: before, balanceAfter: after };
}
async function postGroup(tx, entries, opts = {}) {
  if (!entries.length) throw new LedgerError("A ledger group needs at least one entry", "INVALID");
  if (opts.balanced) {
    let credit = 0n;
    let debit = 0n;
    for (const e of entries) {
      if (e.type === "CREDIT") credit += e.amountPaise;
      else debit += e.amountPaise;
    }
    if (credit !== debit) {
      throw new LedgerError(
        `Unbalanced ledger group: credits ${formatRupees(credit)} vs debits ${formatRupees(debit)}`,
        "INVALID"
      );
    }
  }
  const ordered = [...entries].sort((a, b) => a.walletId < b.walletId ? -1 : a.walletId > b.walletId ? 1 : 0);
  const results = [];
  for (const e of ordered) results.push(await postEntry(tx, e));
  return results;
}
var systemWalletsReady = false;
async function ensureSystemWallets() {
  if (systemWalletsReady) return;
  for (const key of ["ESCROW", "PLATFORM", "TAX", "WITHDRAWAL_HOLD"]) {
    await prisma.wallet.upsert({
      where: { systemKey: key },
      update: {},
      create: { kind: key, systemKey: key }
    });
  }
  systemWalletsReady = true;
}

// server/services/walletService.ts
async function getOrCreateWallet(userId) {
  if (!userId) throw new Error("User ID is required to access wallet");
  const existing = await prisma.wallet.findUnique({
    where: { userId }
  });
  if (existing) return existing;
  try {
    return await prisma.wallet.create({
      data: {
        userId,
        balancePaise: 0n,
        currency: "INR",
        isActive: true
      }
    });
  } catch (err) {
    const retry = await prisma.wallet.findUnique({ where: { userId } });
    if (retry) return retry;
    throw err;
  }
}
async function getWalletBalance(userId) {
  const wallet = await getOrCreateWallet(userId);
  const balancePaise = BigInt(wallet.balancePaise);
  const balanceRupees = Number(balancePaise) / 100;
  return {
    walletId: wallet.id,
    userId: wallet.userId ?? userId,
    balancePaise: balancePaise.toString(),
    balanceRupees,
    currency: wallet.currency,
    isActive: wallet.isActive
  };
}
async function creditWallet(input) {
  const { userId, purpose, referenceId, idempotencyKey, description, metadata } = input;
  const amountPaise = BigInt(input.amountPaise);
  if (amountPaise <= 0n) throw new Error("Credit amount must be greater than zero");
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    throw new Error("A unique idempotencyKey is required for wallet mutations");
  }
  return await runLedgerTx(async (tx) => {
    const wallet = await getUserWallet(tx, userId);
    const entry = await postEntry(tx, {
      walletId: wallet.id,
      type: "CREDIT",
      amountPaise,
      purpose,
      idempotencyKey,
      referenceId,
      description: description || `Wallet credited with \u20B9${Number(amountPaise) / 100}`,
      metadata
    });
    if (entry.replay) {
      return { idempotentReplay: true, transactionId: entry.id, balanceAfter: entry.balanceAfter.toString() };
    }
    return {
      idempotentReplay: false,
      transactionId: entry.id,
      amountPaise: amountPaise.toString(),
      balanceBefore: entry.balanceBefore.toString(),
      balanceAfter: entry.balanceAfter.toString(),
      balanceRupees: Number(entry.balanceAfter) / 100
    };
  });
}
async function debitWallet(input, transaction) {
  const { userId, purpose, referenceId, idempotencyKey, description, metadata } = input;
  const amountPaise = BigInt(input.amountPaise);
  if (amountPaise <= 0n) throw new Error("Debit amount must be greater than zero");
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    throw new Error("A unique idempotencyKey is required for wallet mutations");
  }
  const debit = async (tx) => {
    const wallet = await tx.wallet.findUnique({ where: { userId } });
    if (!wallet) throw new LedgerError("Wallet not found. Top-up required before debiting.", "INSUFFICIENT_FUNDS");
    const entry = await postEntry(tx, {
      walletId: wallet.id,
      type: "DEBIT",
      amountPaise,
      purpose,
      idempotencyKey,
      referenceId,
      description: description || `Wallet debited by \u20B9${Number(amountPaise) / 100}`,
      metadata
    });
    if (entry.replay) {
      return { idempotentReplay: true, transactionId: entry.id, balanceAfter: entry.balanceAfter.toString() };
    }
    return {
      idempotentReplay: false,
      transactionId: entry.id,
      amountPaise: amountPaise.toString(),
      balanceBefore: entry.balanceBefore.toString(),
      balanceAfter: entry.balanceAfter.toString(),
      balanceRupees: Number(entry.balanceAfter) / 100
    };
  };
  return transaction ? debit(transaction) : runLedgerTx(debit);
}
async function getWalletTransactions(userId, limit = 50) {
  const wallet = await getOrCreateWallet(userId);
  const transactions = await prisma.walletTransaction.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: "desc" },
    take: Math.min(limit, 100)
  });
  return transactions.map((t) => ({
    id: t.id,
    amountPaise: t.amountPaise.toString(),
    amountRupees: Number(t.amountPaise) / 100,
    type: t.type,
    purpose: t.purpose,
    status: t.status,
    balanceBefore: t.balanceBefore.toString(),
    balanceAfter: t.balanceAfter.toString(),
    referenceId: t.referenceId,
    description: t.description,
    createdAt: t.createdAt.toISOString()
  }));
}

// server/auth/password.ts
import crypto4 from "node:crypto";
var KEY_LENGTH = 64;
function hashPassword(password, allowShort = false) {
  if (!password || typeof password !== "string" || !allowShort && password.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  const salt = crypto4.randomBytes(16).toString("hex");
  const derived = crypto4.scryptSync(password, salt, KEY_LENGTH);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}
function isPasswordHash(value) {
  return typeof value === "string" && /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(value);
}
function verifyPassword(password, stored) {
  if (!isPasswordHash(stored)) return false;
  const [, salt, expectedHex] = stored.split("$");
  const actual = crypto4.scryptSync(password, salt, KEY_LENGTH);
  const expected = Buffer.from(expectedHex, "hex");
  return expected.length === actual.length && crypto4.timingSafeEqual(expected, actual);
}

// server/auth/authService.ts
var adminRateLimitMap = /* @__PURE__ */ new Map();
function checkAdminRateLimit(ipOrKey) {
  const now = Date.now();
  const entry = adminRateLimitMap.get(ipOrKey);
  if (!entry) return;
  if (entry.blockedUntil && now < entry.blockedUntil) {
    const remainingSec = Math.ceil((entry.blockedUntil - now) / 1e3);
    throw new Error(`Too many administrative attempts. Locked out for ${remainingSec} seconds.`);
  }
  if (now - entry.firstAttemptAt > 15 * 60 * 1e3) {
    adminRateLimitMap.delete(ipOrKey);
  }
}
function recordAdminLoginAttempt(ipOrKey, success) {
  const now = Date.now();
  if (success) {
    adminRateLimitMap.delete(ipOrKey);
    return;
  }
  const entry = adminRateLimitMap.get(ipOrKey) || { attempts: 0, firstAttemptAt: now };
  entry.attempts += 1;
  if (entry.attempts >= 5) {
    entry.blockedUntil = now + 15 * 60 * 1e3;
  }
  adminRateLimitMap.set(ipOrKey, entry);
}
function generateUniqueId(role, phone) {
  const cleanDigits = (phone || "").replace(/\D/g, "");
  const suffix = cleanDigits.length >= 4 ? cleanDigits.slice(-4) : Math.floor(1e3 + Math.random() * 9e3).toString();
  const randomPin = Math.floor(1e3 + Math.random() * 9e3).toString();
  switch (role) {
    case "SUPER_ADMIN":
    case "super_admin":
      return `GMA-SA-${randomPin}`;
    case "OPERATIONS_ADMIN":
    case "admin":
      return `GMA-OPS-${suffix}`;
    case "GOSALA_MANAGER":
    case "manager":
      return `GMA-MGR-${suffix}`;
    case "DRIVER":
    case "driver":
      return `GMA-DRV-${suffix}`;
    case "CUSTOMER":
    case "customer":
    default:
      return `GMA-DEV-${suffix}`;
  }
}
async function generateGuaranteedUniqueId(role, phone) {
  const base = generateUniqueId(role, phone);
  let candidate = base;
  let attempt = 0;
  while (attempt < 10) {
    const existing = await prisma.user.findUnique({ where: { uniqueId: candidate } });
    if (!existing) return candidate;
    attempt++;
    const prefix = base.slice(0, base.lastIndexOf("-") + 1);
    const randomPin = Math.floor(1e3 + Math.random() * 9e3).toString();
    candidate = `${prefix}${randomPin}`;
  }
  return `${base}-${Date.now().toString().slice(-4)}`;
}
function mapDbRoleToFrontend(role) {
  switch (role) {
    case "SUPER_ADMIN":
      return "super_admin";
    case "OPERATIONS_ADMIN":
      return "admin";
    case "GOSALA_MANAGER":
      return "manager";
    case "DRIVER":
      return "driver";
    case "CUSTOMER":
    default:
      return "customer";
  }
}
function mapFrontendToDbRole(role) {
  switch (role) {
    case "super_admin":
      return "SUPER_ADMIN";
    case "admin":
      return "OPERATIONS_ADMIN";
    case "manager":
      return "GOSALA_MANAGER";
    case "driver":
      return "DRIVER";
    case "customer":
    default:
      return "CUSTOMER";
  }
}
function getAuthUserFromHeader(authHeader) {
  if (!authHeader) return null;
  const headerValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (!headerValue || !headerValue.startsWith("Bearer ")) return null;
  const token = headerValue.slice(7).trim();
  const result = verifyJwt(token);
  return result.valid && result.payload ? result.payload : null;
}
async function buildUserSession(user) {
  let assignedGosalas = [];
  if (user.role === "GOSALA_MANAGER") {
    assignedGosalas = (user.managerAssignments || []).filter((a) => {
      if (!a.gosala) return false;
      const meta = getGosalaMeta(a.gosala.id, a.gosala.name);
      if (meta.isActingManager || meta.actAsManagerMyself) return false;
      const gMgrId = meta.managerId || "";
      const gMgrName = (meta.managerName || "").toLowerCase();
      const uCleanId = user.id.startsWith("MGR-") ? user.id.replace(/^MGR-/, "") : user.id;
      const uName = (user.name || "").toLowerCase();
      if (gMgrId || gMgrName && !gMgrName.includes("none")) {
        const idMatch = Boolean(
          gMgrId && (gMgrId === user.id || gMgrId === user.uniqueId || gMgrId === `MGR-${uCleanId.slice(0, 4)}` || gMgrId === `MGR-${uCleanId.slice(0, 8)}` || gMgrId === uCleanId || user.id.includes(gMgrId) || gMgrId.includes(uCleanId) || user.id.startsWith(gMgrId.replace(/^MGR-/, "")))
        );
        const nameMatch = Boolean(
          gMgrName && uName && (gMgrName === uName || gMgrName.includes(uName) || uName.includes(gMgrName))
        );
        return idMatch || nameMatch;
      }
      return true;
    }).map((a) => ({
      id: a.gosala.id,
      name: a.gosala.name
    }));
  } else if (user.role === "OPERATIONS_ADMIN") {
    try {
      const adminEmail = (user.email || "").toLowerCase().trim();
      const adminId = user.id || "";
      const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } });
      allGosalas.forEach((g) => {
        const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
        const govEmail = (g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "").toLowerCase().trim();
        const gAdminId = g.adminId || meta.adminId;
        if (gAdminId && adminId && gAdminId !== adminId) return;
        if (govEmail && adminEmail && govEmail !== adminEmail) return;
        const isDirectMatch = Boolean(adminId && gAdminId === adminId) || Boolean(adminEmail && govEmail === adminEmail);
        if (isDirectMatch) {
          if (!assignedGosalas.some((x) => x.id === g.id)) {
            assignedGosalas.push({ id: g.id, name: g.name });
          }
        }
      });
    } catch {
    }
  }
  const feRole = mapDbRoleToFrontend(user.role);
  const gosalaIds = assignedGosalas.map((g) => g.id);
  const gosalaNames = assignedGosalas.map((g) => g.name);
  const userMeta = getUserMeta(user.email || user.id);
  const driverData = feRole === "driver" ? userMeta.driverData || {
    driverId: user.id.startsWith("DRV-") ? user.id : `DRV-${user.id.slice(0, 4)}`,
    vehicleNumber: "MH-12-Q-4491",
    vehicleType: "Tata 407 (8ft Open Bed)",
    licenseNumber: "DL-142011009823",
    gosalaBase: "Surya",
    status: "Available",
    rating: 4.92,
    totalTrips: 1280,
    phone: user.phone
  } : void 0;
  const customerData = feRole === "customer" ? userMeta.customerData || {
    address: "14 Tulsi Nagar, Kondapur, Hyderabad",
    city: "Hyderabad",
    aadhaarNumber: "XXXX-XXXX-4819",
    memberSince: "Aug 2024",
    totalBookings: 4,
    preferredCeremony: "Griha Pravesh & Kamadhenu Puja"
  } : void 0;
  const isSuper = feRole === "super_admin";
  const token = signJwt({
    userId: user.id,
    uniqueId: user.uniqueId,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: feRole,
    dbRole: user.role,
    gosalaIds,
    gosalaNames,
    adminId: feRole === "admin" ? user.id : void 0,
    originalRole: isSuper ? "super_admin" : void 0,
    isContextSwitched: false,
    driverData,
    customerData
  });
  return {
    token,
    user: {
      id: user.id,
      uniqueId: user.uniqueId,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: feRole,
      dbRole: user.role,
      avatar: user.avatar,
      gosalas: assignedGosalas,
      assignedGosalaNames: gosalaNames,
      originalRole: isSuper ? "super_admin" : void 0,
      isContextSwitched: false,
      driverData,
      customerData,
      adminData: userMeta.adminData
    }
  };
}
async function authenticateOrResolveUser(emailOrPhone, roleHint, password) {
  const query = (emailOrPhone || "").trim().toLowerCase();
  if (!query) throw new Error("Email, phone, or user ID is required");
  const rawDigits = emailOrPhone.replace(/\D/g, "").slice(-10);
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { id: query },
        { uniqueId: { equals: query, mode: "insensitive" } },
        { email: { equals: query, mode: "insensitive" } },
        { phone: { equals: query, mode: "insensitive" } },
        ...rawDigits.length === 10 ? [
          { phone: { contains: rawDigits } },
          { phone: { equals: `+91 ${rawDigits}` } },
          { phone: { equals: `+91${rawDigits}` } },
          { phone: { equals: `+91 ${rawDigits.slice(0, 5)} ${rawDigits.slice(5)}` } }
        ] : []
      ]
    },
    include: { managerAssignments: { include: { gosala: true } } }
  });
  if (!user) throw new Error("Invalid credentials or user not found");
  if (user.isActive === false) throw new Error("Account is inactive");
  if (user.role === "SUPER_ADMIN" || user.role === "OPERATIONS_ADMIN") {
    throw new Error("Administrative accounts must sign in via the secure /admin portal.");
  }
  if (!user.uniqueId) {
    const autoId = generateUniqueId(user.role, user.phone);
    try {
      await prisma.user.update({
        where: { id: user.id },
        data: { uniqueId: autoId }
      });
      user.uniqueId = autoId;
    } catch {
    }
  }
  if (!password) throw new Error("Password is required");
  if (!isPasswordHash(user.password) || !verifyPassword(password, user.password)) {
    throw new Error("Invalid credentials");
  }
  return buildUserSession(user);
}
async function authenticateAdminUser(emailOrPhone, password) {
  const query = (emailOrPhone || "").trim().toLowerCase();
  if (!query) throw new Error("Administrative email, phone, or ID is required");
  const rawDigits = emailOrPhone.replace(/\D/g, "").slice(-10);
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { id: query },
        { uniqueId: { equals: query, mode: "insensitive" } },
        { email: { equals: query, mode: "insensitive" } },
        { phone: { equals: query, mode: "insensitive" } },
        ...rawDigits.length === 10 ? [
          { phone: { contains: rawDigits } },
          { phone: { equals: `+91 ${rawDigits}` } },
          { phone: { equals: `+91${rawDigits}` } },
          { phone: { equals: `+91 ${rawDigits.slice(0, 5)} ${rawDigits.slice(5)}` } }
        ] : []
      ]
    },
    include: { managerAssignments: { include: { gosala: true } } }
  });
  if (!user) throw new Error("Invalid administrative credentials");
  if (user.isActive === false) throw new Error("Account is inactive");
  if (user.role !== "SUPER_ADMIN" && user.role !== "OPERATIONS_ADMIN") {
    throw new Error("Access Denied: Administrative credentials required.");
  }
  if (!password) throw new Error("Password is required");
  if (!isPasswordHash(user.password) || !verifyPassword(password, user.password)) {
    throw new Error("Invalid administrative credentials");
  }
  if (!user.uniqueId) {
    const autoId = generateUniqueId(user.role, user.phone);
    try {
      await prisma.user.update({
        where: { id: user.id },
        data: { uniqueId: autoId }
      });
      user.uniqueId = autoId;
    } catch {
    }
  }
  return buildUserSession(user);
}
async function registerUser(payload) {
  const emailNorm = payload.email.trim().toLowerCase();
  const rawDigits = (payload.phone || "").replace(/\D/g, "").slice(-10);
  const hasValidPhone = rawDigits.length === 10;
  const phoneFormatted = hasValidPhone ? `+91 ${rawDigits}` : `+91 98${Math.floor(1e7 + Math.random() * 9e7)}`;
  if (!payload.name || !payload.email) {
    throw new Error("Full name and email address are required for registration");
  }
  const phoneQuery = hasValidPhone ? [
    { phone: { equals: `+91 ${rawDigits}` } },
    { phone: { equals: `+91${rawDigits}` } },
    { phone: { contains: rawDigits } }
  ] : [];
  const existing = await prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: emailNorm, mode: "insensitive" } },
        ...phoneQuery
      ]
    }
  });
  if (existing) {
    const isEmailMatch = existing.email.toLowerCase() === emailNorm;
    const exDigits = (existing.phone || "").replace(/\D/g, "").slice(-10);
    const isPhoneMatch = hasValidPhone && exDigits === rawDigits;
    if (isEmailMatch && isPhoneMatch) {
      throw new Error(`An account with email "${emailNorm}" is already registered. Please sign in or use "Forgot Password".`);
    } else if (isEmailMatch) {
      throw new Error(`An account with email "${emailNorm}" is already registered. Please sign in with your password or use "Forgot Password" to reset it.`);
    } else if (isPhoneMatch) {
      throw new Error(`The mobile number "${payload.phone.trim()}" is already registered with another account. Please use a different phone number or sign in with your registered email.`);
    } else {
      throw new Error(`An account with matching credentials is already registered. Please sign in instead.`);
    }
  }
  const dbRole = "CUSTOMER";
  const feRole = "customer";
  if (!payload.password || payload.password.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  const passwordHash = hashPassword(payload.password);
  const uniqueId = generateUniqueId("CUSTOMER", phoneFormatted);
  const user = await prisma.user.create({
    data: {
      uniqueId,
      name: payload.name.trim(),
      email: emailNorm,
      phone: phoneFormatted,
      role: dbRole,
      password: passwordHash,
      isActive: true
    }
  });
  const metaPatch = {
    customerData: {
      ...payload.customerData || {},
      memberSince: (/* @__PURE__ */ new Date()).toLocaleDateString("en-IN", { month: "short", year: "numeric" }),
      totalBookings: 0
    }
  };
  saveUserMeta(user.email, metaPatch);
  saveUserMeta(user.id, metaPatch);
  const token = signJwt({
    userId: user.id,
    uniqueId: user.uniqueId || uniqueId,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: feRole,
    dbRole: user.role,
    gosalaIds: [],
    gosalaNames: [],
    customerData: metaPatch.customerData
  });
  return {
    token,
    user: {
      id: user.id,
      uniqueId: user.uniqueId || uniqueId,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: feRole,
      dbRole: user.role,
      avatar: user.avatar,
      gosalas: [],
      assignedGosalaNames: [],
      customerData: metaPatch.customerData
    }
  };
}
async function adminCreateUser(payload, adminUser) {
  const emailNorm = (payload.email || "").trim().toLowerCase();
  const rawDigits = (payload.phone || "").replace(/\D/g, "").slice(-10);
  const hasValidPhone = rawDigits.length === 10;
  const phoneFormatted = hasValidPhone ? `+91 ${rawDigits}` : `+91 98${Math.floor(1e7 + Math.random() * 9e7)}`;
  if (!payload.name || !payload.email) {
    throw new Error("Full name and email address are required for user creation");
  }
  const role = payload.role || "customer";
  const dbRole = mapFrontendToDbRole(role);
  const feRole = mapDbRoleToFrontend(dbRole);
  const passwordRaw = typeof payload.password === "string" ? payload.password : "";
  if (passwordRaw.length < 8) {
    throw new Error("A password of at least 8 characters is required");
  }
  const passwordHash = hashPassword(passwordRaw);
  const existing = await prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: emailNorm, mode: "insensitive" } },
        ...hasValidPhone ? [{ phone: { contains: rawDigits } }] : []
      ]
    }
  });
  let user;
  if (existing) {
    if (adminUser?.role !== "super_admin" || existing.email.toLowerCase() !== emailNorm) {
      throw new Error("An account with that email or phone already exists");
    }
    user = await prisma.user.update({
      where: { id: existing.id },
      data: {
        name: payload.name.trim(),
        phone: phoneFormatted,
        role: dbRole,
        password: passwordHash,
        isActive: true
      }
    });
  } else {
    const uniqueId = await generateGuaranteedUniqueId(dbRole, phoneFormatted);
    user = await prisma.user.create({
      data: {
        uniqueId,
        name: payload.name.trim(),
        email: emailNorm,
        phone: phoneFormatted,
        role: dbRole,
        password: passwordHash,
        isActive: true
      }
    });
  }
  try {
    await getOrCreateWallet(user.id);
  } catch {
  }
  if (dbRole === "GOSALA_MANAGER") {
    const rawGosalas = Array.isArray(payload.assignedGosalaNames) && payload.assignedGosalaNames.length > 0 ? payload.assignedGosalaNames : payload.gosalaName ? [payload.gosalaName] : payload.gosalaId ? [payload.gosalaId] : [];
    for (const gNameOrId of rawGosalas) {
      if (!gNameOrId || gNameOrId === "Unassigned") continue;
      const targetGosala = await prisma.gosala.findFirst({
        where: {
          OR: [{ id: gNameOrId }, { name: gNameOrId }]
        }
      });
      if (targetGosala) {
        await prisma.gosalaManagerAssignment.deleteMany({
          where: {
            gosalaId: targetGosala.id,
            NOT: { userId: user.id }
          }
        });
        await prisma.gosalaManagerAssignment.upsert({
          where: {
            userId_gosalaId: {
              userId: user.id,
              gosalaId: targetGosala.id
            }
          },
          create: {
            userId: user.id,
            gosalaId: targetGosala.id,
            region: targetGosala.region,
            status: "Active"
          },
          update: {
            status: "Active"
          }
        });
        const canonicalMgrId2 = user.uniqueId || `MGR-${user.id.slice(0, 8)}`;
        saveGosalaMeta(targetGosala.id, targetGosala.name, {
          managerId: canonicalMgrId2,
          managerName: user.name,
          caretaker: user.name,
          isActingManager: false,
          actAsManagerMyself: false
        });
      }
    }
    const canonicalMgrId = user.uniqueId || `MGR-${user.id.slice(0, 8)}`;
    const metaPatch = {
      managerData: {
        ...payload.managerData || {},
        managerId: canonicalMgrId,
        assignedDate: (/* @__PURE__ */ new Date()).toISOString()
      }
    };
    saveUserMeta(user.email, metaPatch);
    saveUserMeta(user.id, metaPatch);
  } else if (dbRole === "DRIVER") {
    const metaPatch = {
      driverData: {
        ...payload.driverData || {},
        status: "Active",
        joinedDate: (/* @__PURE__ */ new Date()).toISOString()
      }
    };
    saveUserMeta(user.email, metaPatch);
    saveUserMeta(user.id, metaPatch);
  } else if (dbRole === "CUSTOMER") {
    const metaPatch = {
      customerData: {
        ...payload.customerData || {},
        memberSince: (/* @__PURE__ */ new Date()).toLocaleDateString("en-IN", { month: "short", year: "numeric" }),
        totalBookings: 0
      }
    };
    saveUserMeta(user.email, metaPatch);
    saveUserMeta(user.id, metaPatch);
  }
  const updatedUser = await prisma.user.findUnique({
    where: { id: user.id },
    include: {
      managerAssignments: {
        include: {
          gosala: {
            include: { animals: true }
          }
        }
      }
    }
  });
  return buildUserSession(updatedUser || user);
}
async function getDirectoryAccounts() {
  try {
    const [users, allGosalas] = await Promise.all([
      prisma.user.findMany({
        where: { isActive: true },
        include: {
          managerAssignments: {
            include: { gosala: true }
          }
        },
        orderBy: { createdAt: "asc" }
      }),
      prisma.gosala.findMany({ where: { isActive: true } }).catch(() => [])
    ]);
    if (users && users.length > 0) {
      return users.map((u) => {
        let assignedGosalas = (u.managerAssignments || []).map((a) => ({
          id: a.gosala.id,
          name: a.gosala.name
        }));
        if (u.role === "OPERATIONS_ADMIN" || u.role === "SUPER_ADMIN") {
          const userEmail = (u.email || "").toLowerCase().trim();
          allGosalas.forEach((g) => {
            const meta2 = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
            const govEmail = (g.adminEmail || meta2.governingAdminEmail || meta2.adminEmail || "").toLowerCase().trim();
            const isMatch = g.adminId && g.adminId === u.id || userEmail && govEmail === userEmail;
            if (isMatch && !assignedGosalas.some((x) => x.id === g.id)) {
              assignedGosalas.push({ id: g.id, name: g.name });
            }
          });
        }
        const meta = getUserMeta(u.email || u.id);
        const isSuper = u.role === "SUPER_ADMIN";
        return {
          id: u.id,
          uniqueId: u.uniqueId,
          name: u.name,
          email: u.email,
          phone: u.phone,
          role: mapDbRoleToFrontend(u.role),
          dbRole: u.role,
          assignedGosalaNames: isSuper ? ["All Network Gaushalas"] : assignedGosalas.map((g) => g.name),
          primaryGosala: isSuper ? "Platform Governance" : assignedGosalas[0]?.name || meta.driverData?.gosalaBase || "General Roster",
          driverData: meta.driverData,
          customerData: meta.customerData
        };
      });
    }
    return [];
  } catch (err) {
    console.warn("[getDirectoryAccounts] DB query failed:", err);
    return [];
  }
}
async function getAllUsers() {
  try {
    const [users, allGosalas] = await Promise.all([
      prisma.user.findMany({
        include: {
          managerAssignments: {
            include: { gosala: true }
          }
        },
        orderBy: { createdAt: "desc" }
      }),
      prisma.gosala.findMany({ where: { isActive: true } }).catch(() => [])
    ]);
    if (users && users.length > 0) {
      return users.filter((user) => !metadataObject(user.metadata).archivedAt).map((u) => {
        let assignedGosalas = (u.managerAssignments || []).map((a) => ({
          id: a.gosala.id,
          name: a.gosala.name
        }));
        if (u.role === "OPERATIONS_ADMIN" || u.role === "SUPER_ADMIN") {
          const userEmail = (u.email || "").toLowerCase().trim();
          allGosalas.forEach((g) => {
            const meta2 = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
            const govEmail = (g.adminEmail || meta2.governingAdminEmail || meta2.adminEmail || "").toLowerCase().trim();
            const isMatch = g.adminId && g.adminId === u.id || userEmail && govEmail === userEmail;
            if (isMatch && !assignedGosalas.some((x) => x.id === g.id)) {
              assignedGosalas.push({ id: g.id, name: g.name });
            }
          });
        }
        const meta = getUserMeta(u.email || u.id);
        return {
          id: u.id,
          uniqueId: u.uniqueId,
          name: u.name,
          email: u.email,
          phone: u.phone,
          role: mapDbRoleToFrontend(u.role),
          dbRole: u.role,
          isActive: u.isActive,
          avatar: u.avatar,
          createdAt: u.createdAt,
          assignedGosalaNames: assignedGosalas.map((g) => g.name),
          driverData: meta.driverData,
          customerData: meta.customerData
        };
      });
    }
    return [];
  } catch (err) {
    console.warn("[getAllUsers] DB query failed:", err);
    return [];
  }
}
async function updateUser(id, updates) {
  const data = {};
  if (updates.name) data.name = updates.name.trim();
  if (updates.phone) data.phone = updates.phone.trim();
  if (updates.role) data.role = mapFrontendToDbRole(updates.role);
  if (updates.isActive !== void 0) data.isActive = updates.isActive;
  if (updates.password) {
    data.password = hashPassword(updates.password);
  }
  const updated = await prisma.user.update({
    where: { id },
    data,
    include: { managerAssignments: { include: { gosala: true } } }
  });
  const metaPatch = {};
  if (updates.customerData) metaPatch.customerData = updates.customerData;
  if (updates.driverData) metaPatch.driverData = updates.driverData;
  if (updates.managerData) metaPatch.managerData = updates.managerData;
  if (Object.keys(metaPatch).length > 0) {
    saveUserMeta(updated.email, metaPatch);
    saveUserMeta(updated.id, metaPatch);
  }
  const { password: _password, ...safeUpdated } = updated;
  return safeUpdated;
}
async function archiveAccount(id) {
  return runLedgerTx(async (tx) => {
    const user = await tx.user.findUnique({ where: { id } });
    if (!user) return;
    if (user.role === "SUPER_ADMIN") throw new LedgerError("Super Admin accounts cannot be archived here", "CONFLICT");
    const current = metadataObject(user.metadata);
    if (current.archivedAt) return;
    if (user.role === "OPERATIONS_ADMIN" && await tx.gosala.count({
      where: { OR: [{ adminId: id }, { adminId: null, adminEmail: { equals: user.email, mode: "insensitive" } }] }
    })) {
      throw new LedgerError("Transfer this admin's Gaushala portfolio before archiving the account", "CONFLICT");
    }
    const assignments = await tx.gosalaManagerAssignment.findMany({
      where: { userId: id, status: "Active" },
      include: { gosala: true }
    });
    await tx.user.update({ where: { id, updatedAt: user.updatedAt }, data: {
      isActive: false,
      metadata: { ...current, archivedAt: (/* @__PURE__ */ new Date()).toISOString() }
    } });
    await tx.gosalaManagerAssignment.updateMany({ where: { userId: id }, data: { status: "Inactive" } });
    for (const { gosala } of assignments) {
      const replacement = await tx.gosalaManagerAssignment.findFirst({
        where: { gosalaId: gosala.id, status: "Active", user: { isActive: true } },
        select: { user: { select: { id: true, name: true } } },
        orderBy: { assignedAt: "asc" }
      });
      await tx.gosala.update({
        where: { id: gosala.id, updatedAt: gosala.updatedAt },
        data: { metadata: {
          ...metadataObject(gosala.metadata),
          managerId: replacement?.user.id ?? gosala.adminId ?? "",
          managerName: replacement?.user.name ?? "Operations Admin (Acting Manager)",
          isActingManager: !replacement,
          actAsManagerMyself: !replacement
        } }
      });
    }
  });
}
async function deleteUser(id) {
  const user = await prisma.user.findFirst({
    where: { OR: [{ id }, { uniqueId: id }, { email: { equals: id, mode: "insensitive" } }] },
    select: { id: true, email: true }
  });
  if (user) await archiveAccount(user.id);
  return { id: user?.id ?? id, email: user?.email, deleted: true };
}
async function switchUserContext(caller, targetRole) {
  if (!caller || !caller.userId) {
    const err = new Error("Unauthenticated: Valid session token is required to switch context");
    err.status = 401;
    throw err;
  }
  if (targetRole !== "super_admin" && targetRole !== "admin") {
    const err = new Error("Invalid target role. Context switching is strictly limited to 'super_admin' or 'admin'");
    err.status = 400;
    throw err;
  }
  const dbUser = await prisma.user.findUnique({
    where: { id: caller.userId },
    include: { managerAssignments: { include: { gosala: true } } }
  });
  if (!dbUser || dbUser.isActive === false) {
    const err = new Error("Account not found or inactive");
    err.status = 401;
    throw err;
  }
  if (dbUser.role !== "SUPER_ADMIN") {
    console.warn(`[SECURITY ALERT] Unauthorized context switch attempt by non-super-admin user ${dbUser.email} (DB Role: ${dbUser.role})`);
    const err = new Error("Forbidden: Only genuine Super Admin accounts can switch execution context");
    err.status = 403;
    throw err;
  }
  const userMeta = getUserMeta(dbUser.email || dbUser.id);
  if (targetRole === "admin") {
    const adminEmail = (dbUser.email || "").toLowerCase().trim();
    const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } });
    const personalGosalas = [];
    allGosalas.forEach((g) => {
      const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
      const govEmail = (g.adminEmail || meta.governingAdminEmail || "").toLowerCase().trim();
      const adminIdMatch = Boolean(meta.adminId && meta.adminId === dbUser.id || g.adminId && g.adminId === dbUser.id);
      if (govEmail && govEmail === adminEmail || adminIdMatch) {
        personalGosalas.push({ id: g.id, name: g.name });
      }
    });
    const gosalaIds = personalGosalas.map((g) => g.id);
    const gosalaNames = personalGosalas.map((g) => g.name);
    const uniqueId = dbUser.uniqueId || generateUniqueId(dbUser.role, dbUser.phone);
    const token = signJwt({
      userId: dbUser.id,
      uniqueId,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      role: "admin",
      dbRole: "OPERATIONS_ADMIN",
      gosalaIds,
      gosalaNames,
      adminId: dbUser.id,
      originalRole: "super_admin",
      isContextSwitched: true,
      contextSwitchedAt: Math.floor(Date.now() / 1e3),
      driverData: caller.driverData,
      customerData: caller.customerData
    });
    return {
      token,
      user: {
        id: dbUser.id,
        uniqueId,
        name: dbUser.name,
        email: dbUser.email,
        phone: dbUser.phone,
        role: "admin",
        dbRole: "OPERATIONS_ADMIN",
        avatar: dbUser.avatar,
        gosalas: personalGosalas,
        assignedGosalaNames: gosalaNames,
        originalRole: "super_admin",
        isContextSwitched: true,
        driverData: caller.driverData,
        customerData: caller.customerData,
        adminData: userMeta.adminData
      }
    };
  } else {
    const uniqueId = dbUser.uniqueId || generateUniqueId(dbUser.role, dbUser.phone);
    const token = signJwt({
      userId: dbUser.id,
      uniqueId,
      name: dbUser.name,
      email: dbUser.email,
      phone: dbUser.phone,
      role: "super_admin",
      dbRole: "SUPER_ADMIN",
      gosalaIds: [],
      gosalaNames: ["All Network Gaushalas"],
      originalRole: "super_admin",
      isContextSwitched: false,
      contextSwitchedAt: Math.floor(Date.now() / 1e3),
      driverData: caller.driverData,
      customerData: caller.customerData
    });
    return {
      token,
      user: {
        id: dbUser.id,
        uniqueId,
        name: dbUser.name,
        email: dbUser.email,
        phone: dbUser.phone,
        role: "super_admin",
        dbRole: "SUPER_ADMIN",
        avatar: dbUser.avatar,
        gosalas: [],
        assignedGosalaNames: ["All Network Gaushalas"],
        originalRole: "super_admin",
        isContextSwitched: false,
        driverData: caller.driverData,
        customerData: caller.customerData,
        adminData: userMeta.adminData
      }
    };
  }
}

// server/services/resendService.ts
import nodemailer from "nodemailer";
import dns from "node:dns";
async function sendOtpEmail({
  toEmail,
  userName = "Devotee",
  otp,
  expiryMinutes = 10,
  purpose = "PASSWORD_RESET",
  detail = ""
}) {
  const normEmail = toEmail.trim().toLowerCase();
  if (normEmail.endsWith(".test") || normEmail.endsWith(".example") || normEmail.includes("example.com")) {
    console.log(`[Test Mock Dispatch] OTP for ${normEmail}: ${otp}`);
    return { success: true, id: `<test-${Date.now()}@gomaa.test>`, simulated: true };
  }
  const subject = `Your GOMAA Verification Code: ${otp}`;
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>GOMAA Verification Code</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f7f5f0; margin: 0; padding: 24px; color: #201c16; }
    .card { max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 8px; border: 1px solid #e6e0d4; padding: 36px 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.04); }
    .header { display: flex; align-items: center; gap: 12px; margin-bottom: 24px; border-bottom: 1px solid #f0ebe0; padding-bottom: 16px; }
    .logo-badge { width: 36px; height: 36px; background-color: #d97706; color: #ffffff; border-radius: 4px; display: inline-flex; align-items: center; justify-content: center; font-weight: bold; font-size: 18px; }
    .brand-title { font-size: 20px; font-weight: 700; color: #201c16; margin: 0; }
    .brand-sub { font-size: 11px; text-transform: uppercase; letter-spacing: 0.15em; color: #78716c; margin: 2px 0 0 0; }
    .greeting { font-size: 15px; font-weight: 600; color: #201c16; margin-bottom: 8px; }
    .lead-text { font-size: 13.5px; line-height: 1.5; color: #44403c; margin-bottom: 24px; }
    .otp-container { background: #fffbeb; border: 1.5px dashed #f59e0b; border-radius: 6px; padding: 18px; text-align: center; margin: 24px 0; }
    .otp-code { font-family: 'Courier New', monospace; font-size: 32px; font-weight: 800; letter-spacing: 0.25em; color: #b45309; }
    .otp-hint { font-size: 11.5px; color: #78716c; margin-top: 6px; }
    .security-notice { font-size: 12px; line-height: 1.5; color: #78716c; background: #f5f5f4; border-radius: 4px; padding: 12px 14px; margin-top: 24px; }
    .footer { margin-top: 32px; text-align: center; font-size: 11px; color: #a8a29e; border-top: 1px solid #f0ebe0; padding-top: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="logo-badge">G</div>
      <div>
        <h1 class="brand-title">GOMAA</h1>
        <p class="brand-sub">Sacred Operations &amp; Welfare Platform</p>
      </div>
    </div>
    
    <div class="greeting">Namaste ${userName},</div>
    <p class="lead-text">
      ${purpose === "WITHDRAWAL" ? `We received a request to withdraw money from your GOMAA wallet${detail ? ` (${detail})` : ""}. Enter the single-use code below to confirm it:` : "We received a request to verify your identity and reset your account password on the GOMAA platform. Please use the single-use verification code below:"}
    </p>

    <div class="otp-container">
      <div class="otp-code">${otp}</div>
      <div class="otp-hint">Expires in ${expiryMinutes} minutes \xB7 Never share this code with anyone</div>
    </div>

    <div class="security-notice">
      <strong>Security Alert:</strong> ${purpose === "WITHDRAWAL" ? "If you did not ask to withdraw money, do not share this code with anyone and tell the Super Admin straight away. No money moves until the code is entered." : "If you did not initiate this password recovery request, your account may be secure, but someone may have typed your email address by mistake. You can safely ignore this email; no changes have been made to your credentials."}
    </div>

    <div class="footer">
      GOMAA Sacred Operations Platform \xB7 Governed by Vedic Care &amp; Multi-Tenant Platform Security
    </div>
  </div>
</body>
</html>
`;
  const text2 = `Namaste ${userName},

${purpose === "WITHDRAWAL" ? `Your GOMAA code to confirm a withdrawal${detail ? ` of ${detail}` : ""} is: ${otp}` : `Your GOMAA verification code is: ${otp}`}

This single-use code expires in ${expiryMinutes} minutes.
Never share this code with anyone.

${purpose === "WITHDRAWAL" ? "If you did not ask to withdraw money, tell the Super Admin straight away. No money moves until the code is entered." : "If you did not request this, you can safely ignore this email."}

\u2014 GOMAA Operations
Sacred Operations & Cattle Welfare Platform`;
  const gmailUser = (process.env.GMAIL_USER || "").replace(/["']/g, "").trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").replace(/["'\s]/g, "").trim();
  if (gmailUser && gmailPass) {
    try {
      const hostIp = await new Promise((resolve) => {
        dns.lookup("smtp.gmail.com", { family: 4 }, (err, address) => {
          if (!err && address) {
            resolve(address);
          } else {
            resolve("192.178.211.108");
          }
        });
      });
      const transporter = nodemailer.createTransport({
        host: hostIp,
        port: 465,
        secure: true,
        tls: { servername: "smtp.gmail.com" },
        connectionTimeout: 8e3,
        greetingTimeout: 8e3,
        socketTimeout: 1e4,
        auth: {
          user: gmailUser,
          pass: gmailPass
        }
      });
      const info = await transporter.sendMail({
        from: `"GOMAA Security" <${gmailUser}>`,
        to: toEmail,
        subject: purpose === "WITHDRAWAL" ? `[GOMAA] Withdrawal confirmation code: ${otp}` : `[GOMAA] Verification Code: ${otp}`,
        text: text2,
        html,
        headers: {
          "X-Priority": "1",
          "Priority": "urgent",
          "Importance": "high"
        }
      });
      console.log(`[Gmail SMTP Success] OTP sent to ${toEmail} (MessageId: ${info.messageId})`);
      return { success: true, id: info.messageId };
    } catch (err) {
      console.error("[Gmail SMTP Error]:", err.message);
    }
  }
  const apiKey = (process.env.RESEND_API_KEY || "").trim();
  const fromEmail = (process.env.RESEND_FROM_EMAIL || "GOMAA Operations <onboarding@resend.dev>").trim();
  if (apiKey) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [toEmail],
          subject,
          html
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.error("[Resend API Error]:", data);
        if (process.env.NODE_ENV !== "production") console.log(`[FALLBACK CODE DISPATCH] OTP for ${toEmail}: ${otp}`);
        return {
          success: false,
          error: data.message || `Resend HTTP ${res.status}`
        };
      }
      console.log(`[Resend Success] Email OTP sent to ${toEmail} (MessageId: ${data.id})`);
      return {
        success: true,
        id: data.id
      };
    } catch (err) {
      console.error("[Resend Fetch Error]:", err.message);
      return {
        success: false,
        error: err.message
      };
    }
  }
  if (process.env.NODE_ENV === "production") {
    console.error("[EMAIL] No email gateway is configured; the code was NOT sent.");
    return { success: false, error: "No email gateway configured" };
  }
  console.log(`
========================================================================`);
  console.log(`[EMAIL DISPATCH NOTICE] Neither GMAIL_APP_PASSWORD nor RESEND_API_KEY configured.`);
  console.log(`[OUT-OF-BAND DISPATCH] Password Reset OTP for ${toEmail}: ${otp}`);
  console.log(`[EXPIRY] Valid for ${expiryMinutes} minutes. Set GMAIL_APP_PASSWORD or RESEND_API_KEY for live emails.`);
  console.log(`========================================================================
`);
  return { success: true, simulated: true };
}
function msg91EmailConfigured() {
  return Boolean(
    (process.env.MSG91_AUTH_KEY || "").trim() && (process.env.MSG91_EMAIL_DOMAIN || "").trim() && (process.env.MSG91_EMAIL_FROM || "").trim() && (process.env.MSG91_EMAIL_TEMPLATE_ID || "").trim()
  );
}
async function sendViaMsg91Email(to, name, subject, text2) {
  try {
    const res = await fetch("https://control.msg91.com/api/v5/email/send", {
      method: "POST",
      headers: { authkey: (process.env.MSG91_AUTH_KEY || "").trim(), "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        recipients: [{ to: [{ name: name || to, email: to }], variables: { name: name || "Devotee", title: subject, message: text2 } }],
        from: { name: "GOMAA", email: (process.env.MSG91_EMAIL_FROM || "").trim() },
        domain: (process.env.MSG91_EMAIL_DOMAIN || "").trim(),
        template_id: (process.env.MSG91_EMAIL_TEMPLATE_ID || "").trim()
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status !== "fail" && data?.hasError !== true) return { success: true, id: data?.data?.unique_id || data?.message };
    return { success: false, error: String(data?.errors || data?.message || `MSG91 email HTTP ${res.status}`) };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
var escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function notificationHtml(subject, text2) {
  const body = escapeHtml(text2).split(/\n\n+/).map((p) => `<p style="margin:0 0 14px 0;font-size:14px;line-height:1.55;color:#44403c">${p.replace(/\n/g, "<br>")}</p>`).join("");
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f7f5f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e6e0d4;border-radius:8px;padding:28px 28px 20px">
<div style="font-size:18px;font-weight:700;color:#201c16;margin-bottom:4px">GOMAA</div>
<div style="font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#78716c;margin-bottom:20px">${escapeHtml(subject)}</div>
${body}
<div style="margin-top:22px;padding-top:14px;border-top:1px solid #f0ebe0;font-size:11px;color:#a8a29e">GOMAA Sacred Operations Platform. This is an automated message.</div>
</div></body></html>`;
}
async function sendNotificationEmail({ toEmail, subject, text: text2, name }) {
  const to = toEmail.trim().toLowerCase();
  if (!to || to.endsWith(".invalid") || to.endsWith(".test") || to.endsWith(".example") || to.includes("example.com")) {
    return { success: true, simulated: true };
  }
  const html = notificationHtml(subject, text2);
  if (msg91EmailConfigured()) {
    const r = await sendViaMsg91Email(to, name || "", subject, text2);
    if (r.success) return r;
    console.warn(`[MSG91 email] not sent, trying fallback: ${r.error}`);
  }
  const gmailUser = (process.env.GMAIL_USER || "").replace(/["']/g, "").trim();
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").replace(/["'\s]/g, "").trim();
  if (gmailUser && gmailPass) {
    try {
      const hostIp = await new Promise((resolve) => {
        dns.lookup("smtp.gmail.com", { family: 4 }, (err, address) => resolve(!err && address ? address : "192.178.211.108"));
      });
      const transporter = nodemailer.createTransport({
        host: hostIp,
        port: 465,
        secure: true,
        tls: { servername: "smtp.gmail.com" },
        connectionTimeout: 8e3,
        greetingTimeout: 8e3,
        socketTimeout: 1e4,
        auth: { user: gmailUser, pass: gmailPass }
      });
      const info = await transporter.sendMail({ from: `"GOMAA" <${gmailUser}>`, to, subject: `[GOMAA] ${subject}`, text: text2, html });
      return { success: true, id: info.messageId };
    } catch (err) {
      console.error("[Gmail SMTP notification error]:", err.message);
    }
  }
  const apiKey = (process.env.RESEND_API_KEY || "").trim();
  const fromEmail = (process.env.RESEND_FROM_EMAIL || "GOMAA Operations <onboarding@resend.dev>").trim();
  if (apiKey) {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: fromEmail, to: [to], subject: `[GOMAA] ${subject}`, html, text: text2 })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { success: false, error: data.message || `Resend HTTP ${res.status}` };
      return { success: true, id: data.id };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  console.log(`[EMAIL NOT SENT: no Gmail or Resend configured] To: ${to} | ${subject}`);
  return { success: false, error: "No email gateway configured" };
}

// server/services/smsService.ts
function indianMobile(toPhone) {
  const d = String(toPhone || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) return d.slice(2);
  if (d.length === 10) return d;
  return "";
}
async function sendTemplateSms({
  toPhone,
  templateId,
  vars = {}
}) {
  const authKey = (process.env.MSG91_AUTH_KEY || "").trim();
  const mobile = indianMobile(toPhone);
  if (!authKey || !templateId) return { success: false, error: "MSG91 is not configured for this message" };
  if (!mobile) return { success: false, error: "No valid Indian mobile number on this account" };
  try {
    const res = await fetch("https://control.msg91.com/api/v5/flow", {
      method: "POST",
      headers: { authkey: authKey, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        template_id: templateId,
        short_url: "0",
        recipients: [{ mobiles: `91${mobile}`, ...vars }]
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.type === "success") return { success: true, provider: "msg91", messageId: data.message };
    return { success: false, error: data?.message || `MSG91 HTTP ${res.status}` };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
function whatsappConfigured() {
  return Boolean(
    (process.env.MSG91_AUTH_KEY || "").trim() && (process.env.MSG91_WHATSAPP_NUMBER || "").trim() && (process.env.MSG91_WHATSAPP_NAMESPACE || "").trim()
  );
}
async function sendWhatsAppTemplate({
  toPhone,
  template,
  vars,
  language = "en",
  urlButtonValue
}) {
  if (!whatsappConfigured()) return { success: false, error: "MSG91 WhatsApp is not configured" };
  const mobile = indianMobile(toPhone);
  if (!mobile) return { success: false, error: "No valid Indian mobile number on this account" };
  const components = {};
  vars.forEach((v, i) => {
    components[`body_${i + 1}`] = { type: "text", value: String(v).replace(/\s+/g, " ").trim().slice(0, 60) || "-" };
  });
  const allComponents = { ...components };
  if (urlButtonValue) allComponents.button_1 = { subtype: "url", type: "text", value: urlButtonValue };
  try {
    const res = await fetch("https://control.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/", {
      method: "POST",
      headers: { authkey: (process.env.MSG91_AUTH_KEY || "").trim(), "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        integrated_number: (process.env.MSG91_WHATSAPP_NUMBER || "").trim(),
        content_type: "template",
        payload: {
          messaging_product: "whatsapp",
          type: "template",
          template: {
            name: template,
            language: { code: language, policy: "deterministic" },
            namespace: (process.env.MSG91_WHATSAPP_NAMESPACE || "").trim(),
            to_and_components: [{ to: [`91${mobile}`], components: allComponents }]
          }
        }
      })
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.status !== "fail" && data?.hasError !== true) {
      return { success: true, provider: "msg91", messageId: data?.request_id || data?.data?.request_id || data?.message };
    }
    return { success: false, error: String(data?.errors || data?.message || `MSG91 WhatsApp HTTP ${res.status}`) };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
async function sendOtpSms({
  toPhone,
  otp,
  expiryMinutes = 10,
  purpose = "PASSWORD_RESET"
}) {
  const rawDigits = toPhone.replace(/\D/g, "");
  const indian10Digits = rawDigits.length === 12 && rawDigits.startsWith("91") ? rawDigits.slice(2) : rawDigits.length === 10 ? rawDigits : "";
  const e164Phone = toPhone.startsWith("+") ? toPhone.replace(/\s+/g, "") : `+${rawDigits}`;
  if (process.env.NODE_ENV === "test") return { success: true, provider: "simulated" };
  const msg91AuthKey = (process.env.MSG91_AUTH_KEY || "").trim();
  const msg91TemplateId = (purpose === "WITHDRAWAL" ? (process.env.MSG91_TEMPLATE_WITHDRAWAL_OTP || "").trim() : "") || (process.env.MSG91_TEMPLATE_ID || "").trim();
  const fast2smsKey = (process.env.FAST2SMS_API_KEY || "").trim();
  const twilioSid = (process.env.TWILIO_ACCOUNT_SID || "").trim();
  const twilioAuth = (process.env.TWILIO_AUTH_TOKEN || "").trim();
  const twilioFrom = (process.env.TWILIO_PHONE_NUMBER || "").trim();
  if (msg91AuthKey && indian10Digits) {
    try {
      const templateParam = msg91TemplateId ? `&template_id=${encodeURIComponent(msg91TemplateId)}` : "";
      const url = `https://control.msg91.com/api/v5/otp?mobile=91${indian10Digits}&authkey=${encodeURIComponent(msg91AuthKey)}&otp=${encodeURIComponent(otp)}${templateParam}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        }
      });
      const data = await res.json().catch(() => ({}));
      if (data?.type === "success" || res.ok) {
        return { success: true, provider: "msg91", messageId: data.message };
      }
      console.warn("[MSG91 Notice]:", data);
    } catch (err) {
      console.error("[MSG91 Error]:", err.message);
    }
  }
  if (fast2smsKey && indian10Digits) {
    try {
      const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
        method: "POST",
        headers: {
          authorization: fast2smsKey,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          route: "otp",
          variables_values: otp,
          numbers: indian10Digits
        })
      });
      const data = await res.json().catch(() => ({}));
      if (data?.return === true) {
        return { success: true, provider: "fast2sms", messageId: data.request_id };
      }
      console.warn("[Fast2SMS Notice]:", data);
    } catch (err) {
      console.error("[Fast2SMS Error]:", err.message);
    }
  }
  if (twilioSid && twilioAuth && twilioFrom) {
    try {
      const basicAuth = Buffer.from(`${twilioSid}:${twilioAuth}`).toString("base64");
      const params = new URLSearchParams();
      params.append("To", e164Phone);
      params.append("From", twilioFrom);
      params.append("Body", `Your GOMAA verification code is: ${otp}. Valid for ${expiryMinutes} minutes. Never share this code.`);
      const res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${basicAuth}`,
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body: params.toString()
        }
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.sid) {
        return { success: true, provider: "twilio", messageId: data.sid };
      }
      console.warn("[Twilio SMS Notice]:", data);
    } catch (err) {
      console.error("[Twilio Error]:", err.message);
    }
  }
  if (process.env.NODE_ENV === "production") {
    console.error("[SMS] No SMS gateway accepted the message; the code was NOT sent.");
    return { success: false, error: "No SMS gateway available" };
  }
  console.log(`
========================================================================`);
  console.log(`[MOBILE SMS OTP DISPATCH] Out-of-band delivery to: ${toPhone}`);
  console.log(`[VERIFICATION CODE] ${otp}`);
  console.log(`[EXPIRY] Valid for ${expiryMinutes} minutes.`);
  console.log(`========================================================================
`);
  if (!msg91AuthKey && !fast2smsKey && !twilioSid) {
    return {
      success: false,
      error: "No SMS gateway configured. Please use 'Email Address' verification to receive your code, or configure MSG91 in environment settings."
    };
  }
  return {
    success: false,
    error: "Carrier SMS failed (Indian Telecom DLT website verification required on Fast2SMS). Please use 'Email Address' verification to receive your 6-digit code."
  };
}

// server/services/otpService.ts
import crypto5 from "node:crypto";
function maskIdentifier(id, channel) {
  if (channel === "EMAIL" || id.includes("@")) {
    const [local, domain] = id.split("@");
    if (!domain) return id;
    const visible = local.length > 2 ? local[0] + "***" + local[local.length - 1] : local[0] + "***";
    return `${visible}@${domain}`;
  } else {
    const clean = id.replace(/\s+/g, "");
    if (clean.length > 6) {
      return clean.slice(0, 4) + "******" + clean.slice(-2);
    }
    return id;
  }
}
function hashOtp(otp) {
  const salt = crypto5.randomBytes(16).toString("hex");
  const derived = crypto5.scryptSync(otp, salt, 32);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}
function verifyOtpHash(otp, storedHash) {
  if (!storedHash || !storedHash.startsWith("scrypt$")) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3) return false;
  const [, salt, digest2] = parts;
  if (!salt || !digest2) return false;
  const derived = crypto5.scryptSync(otp, salt, 32).toString("hex");
  const bufExpected = Buffer.from(digest2);
  const bufActual = Buffer.from(derived);
  return bufExpected.length === bufActual.length && crypto5.timingSafeEqual(bufExpected, bufActual);
}
var otpTableVerified = false;
async function ensureOtpTable() {
  if (otpTableVerified) return;
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "verification_otps" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "identifier" TEXT NOT NULL,
        "otpHash" TEXT NOT NULL,
        "channel" TEXT NOT NULL DEFAULT 'EMAIL',
        "purpose" TEXT NOT NULL DEFAULT 'PASSWORD_RESET',
        "attempts" INTEGER NOT NULL DEFAULT 0,
        "maxAttempts" INTEGER NOT NULL DEFAULT 5,
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "used" BOOLEAN NOT NULL DEFAULT false,
        "usedAt" TIMESTAMP(3),
        "ipAddress" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    try {
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "verification_otps_identifier_purpose_used_idx" 
          ON "verification_otps"("identifier", "purpose", "used");
      `);
    } catch {
    }
    otpTableVerified = true;
  } catch (err) {
    console.warn("[OTP Schema Self-Heal Notice]:", err.message);
  }
}
async function requestPasswordResetOtp(emailOrPhone, channel = "EMAIL", ipAddress) {
  const norm = emailOrPhone.trim().toLowerCase();
  if (!norm) {
    throw new Error("Registered email or phone number is required");
  }
  const rawDigits = emailOrPhone.replace(/\D/g, "").slice(-10);
  await ensureOtpTable();
  const activeUsers = await prisma.user.findMany({
    where: { isActive: true },
    select: { id: true, email: true, phone: true, name: true }
  });
  const user = activeUsers.find((u) => {
    if (u.email.toLowerCase() === norm) return true;
    if (rawDigits.length === 10) {
      const uDigits = (u.phone || "").replace(/\D/g, "").slice(-10);
      if (uDigits && uDigits === rawDigits) return true;
    }
    return false;
  });
  if (!user) {
    if (channel === "PHONE") {
      throw new Error(`No registered account found with mobile number "${emailOrPhone}". Please verify your 10-digit number or use your registered email address.`);
    } else {
      throw new Error(`No registered account found with email "${norm}". Please check for typos or sign in with your registered account.`);
    }
  }
  const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1e3);
  const recentCountRows = await prisma.$queryRawUnsafe(
    `SELECT COUNT(*)::int as count FROM "verification_otps" 
     WHERE "identifier" = $1 AND "purpose" = 'PASSWORD_RESET' AND "createdAt" > $2`,
    user.email.toLowerCase(),
    fifteenMinutesAgo
  );
  const recentCount = recentCountRows[0]?.count || 0;
  if (recentCount >= 5) {
    throw new Error("Too many verification requests. Please wait 15 minutes before requesting another code.");
  }
  const rawOtp = crypto5.randomInt(1e5, 999999).toString();
  const otpHash = hashOtp(rawOtp);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1e3);
  const otpId = crypto5.randomUUID();
  const primaryId = channel === "PHONE" && rawDigits.length === 10 ? rawDigits : user.email.toLowerCase();
  await prisma.$executeRawUnsafe(
    `INSERT INTO "verification_otps" 
     ("id", "identifier", "otpHash", "channel", "purpose", "attempts", "maxAttempts", "expiresAt", "used", "ipAddress", "createdAt") 
     VALUES ($1, $2, $3, $4, 'PASSWORD_RESET', 0, 5, $5, false, $6, NOW())`,
    otpId,
    primaryId,
    otpHash,
    channel,
    expiresAt,
    ipAddress || null
  );
  if (primaryId !== user.email.toLowerCase()) {
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "verification_otps" 
         ("id", "identifier", "otpHash", "channel", "purpose", "attempts", "maxAttempts", "expiresAt", "used", "ipAddress", "createdAt") 
         VALUES ($1, $2, $3, $4, 'PASSWORD_RESET', 0, 5, $5, false, $6, NOW())`,
        crypto5.randomUUID(),
        user.email.toLowerCase(),
        otpHash,
        channel,
        expiresAt,
        ipAddress || null
      );
    } catch {
    }
  }
  if (channel === "EMAIL") {
    const emailResult = await sendOtpEmail({
      toEmail: user.email,
      userName: user.name,
      otp: rawOtp,
      expiryMinutes: 10
    });
    if (!emailResult.success) {
      throw new Error(
        emailResult.error || "Email verification dispatch is temporarily unavailable. Please verify your email configuration or try again in a few moments."
      );
    }
  } else {
    const template = (process.env.MSG91_WHATSAPP_LOGIN_OTP_TEMPLATE || process.env.MSG91_WHATSAPP_OTP_TEMPLATE || "").trim();
    if (process.env.NODE_ENV === "test") {
    } else if (!template || !whatsappConfigured()) {
      throw new Error("WhatsApp verification is not available right now. Please use 'Email Verification' to receive your code.");
    } else {
      const waResult = await sendWhatsAppTemplate({
        toPhone: user.phone || emailOrPhone,
        template,
        vars: [rawOtp],
        urlButtonValue: rawOtp
      });
      if (!waResult.success) {
        throw new Error("We could not send the WhatsApp message. Please check that your registered number has WhatsApp, or use 'Email Verification'.");
      }
    }
  }
  const targetIdentifier = channel === "PHONE" ? user.phone || emailOrPhone : user.email;
  return {
    ok: true,
    message: `A 6-digit verification code has been dispatched to ${maskIdentifier(targetIdentifier, channel)}.`,
    channel,
    maskedTarget: maskIdentifier(targetIdentifier, channel)
  };
}
async function verifyOtpAndGenerateResetToken(emailOrPhone, submittedOtp) {
  const norm = emailOrPhone.trim().toLowerCase();
  const cleanOtp = (submittedOtp || "").trim();
  if (!norm || !cleanOtp) {
    throw new Error("Email/phone and 6-digit verification code are required");
  }
  const rawDigits = emailOrPhone.replace(/\D/g, "").slice(-10);
  await ensureOtpTable();
  const allUsers = await prisma.user.findMany({
    select: { id: true, email: true, phone: true, name: true }
  });
  const user = allUsers.find((u) => {
    if (u.email.toLowerCase() === norm) return true;
    if (rawDigits.length === 10) {
      const uDigits = (u.phone || "").replace(/\D/g, "").slice(-10);
      if (uDigits && uDigits === rawDigits) return true;
    }
    return false;
  });
  const lookupIds = [norm];
  if (rawDigits.length === 10) lookupIds.push(rawDigits);
  if (user) {
    if (user.email) lookupIds.push(user.email.toLowerCase());
    if (user.phone) {
      lookupIds.push(user.phone.toLowerCase());
      const userDigits = user.phone.replace(/\D/g, "").slice(-10);
      if (userDigits.length === 10) lookupIds.push(userDigits);
    }
  }
  const uniqueIds = Array.from(new Set(lookupIds));
  const rows = await prisma.$queryRawUnsafe(
    `SELECT * FROM "verification_otps" 
     WHERE "identifier" = ANY($1::text[]) AND "purpose" = 'PASSWORD_RESET' AND "used" = false AND "expiresAt" > NOW() 
     ORDER BY "createdAt" DESC`,
    uniqueIds
  );
  if (!rows || rows.length === 0) {
    throw new Error("No active verification code found for this account. Please click 'Resend Code' to receive a new 6-digit OTP.");
  }
  let matchedRecord = null;
  for (const r of rows) {
    if (r.attempts < r.maxAttempts && verifyOtpHash(cleanOtp, r.otpHash)) {
      matchedRecord = r;
      break;
    }
  }
  if (!matchedRecord) {
    const latest = rows[0];
    await prisma.$executeRawUnsafe(
      `UPDATE "verification_otps" SET "attempts" = "attempts" + 1 WHERE "id" = $1`,
      latest.id
    );
    const remaining = latest.maxAttempts - (latest.attempts + 1);
    throw new Error(`Invalid verification code. ${remaining > 0 ? `${remaining} attempts remaining.` : "Code locked. Please click 'Resend Code'."}`);
  }
  const resetToken = signResetToken({
    purpose: "PASSWORD_RESET",
    identifier: user ? user.email.toLowerCase() : norm,
    otpId: matchedRecord.id
  }, 600);
  return {
    ok: true,
    resetToken,
    message: "Identity verified successfully. You may now set a new password."
  };
}
async function resetPasswordWithToken(emailOrPhone, resetToken, newPassword) {
  const norm = emailOrPhone.trim().toLowerCase();
  if (!norm || !resetToken || !newPassword) {
    throw new Error("Email, reset token, and new password are required");
  }
  if (newPassword.length < 8) {
    throw new Error("Password must be at least 8 characters long");
  }
  const verified = verifyResetToken(resetToken);
  if (!verified.valid || !verified.payload || verified.payload.purpose !== "PASSWORD_RESET") {
    throw new Error("Invalid or expired reset token. Please restart the verification process.");
  }
  const rawDigits = emailOrPhone.replace(/\D/g, "").slice(-10);
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: norm, mode: "insensitive" } },
        { phone: { equals: norm, mode: "insensitive" } },
        ...rawDigits.length === 10 ? [{ phone: { contains: rawDigits } }] : []
      ],
      isActive: true
    }
  });
  if (!user) {
    throw new Error("Account not found");
  }
  const tokenIdent = (verified.payload.identifier || "").toLowerCase();
  const userEmail = (user.email || "").toLowerCase();
  const userPhone = (user.phone || "").toLowerCase();
  const userPhoneDigits = user.phone ? user.phone.replace(/\D/g, "").slice(-10) : "";
  const matches = tokenIdent === norm || tokenIdent === userEmail || tokenIdent === userPhone || rawDigits.length === 10 && tokenIdent === rawDigits || userPhoneDigits && tokenIdent === userPhoneDigits;
  if (!matches) {
    throw new Error("Reset token does not match the requested account identity.");
  }
  const otpId = verified.payload.otpId;
  if (otpId) {
    const otpRows = await prisma.$queryRawUnsafe(
      `SELECT "used" FROM "verification_otps" WHERE "id" = $1`,
      otpId
    );
    if (otpRows[0]?.used === true) {
      throw new Error("This reset token has already been used. Please request a new code.");
    }
  }
  if (!user) {
    throw new Error("Account not found");
  }
  const newHash = hashPassword(newPassword);
  await prisma.user.update({
    where: { id: user.id },
    data: { password: newHash }
  });
  if (otpId) {
    await prisma.$executeRawUnsafe(
      `UPDATE "verification_otps" SET "used" = true, "usedAt" = NOW() WHERE "id" = $1`,
      otpId
    );
  }
  console.log(`[SECURITY AUDIT] Password successfully reset for user ${user.email} (${user.id})`);
  return {
    ok: true,
    message: "Password updated successfully. You can now sign in with your new password.",
    user: {
      id: user.id,
      name: user.name,
      email: user.email
    }
  };
}

// server/services/notifyService.ts
var transports = { email: sendNotificationEmail, sms: sendTemplateSms, whatsapp: sendWhatsAppTemplate };
var overridden = false;
var inr = (paise) => `\u20B9${(Number(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
var short = (s, n = 28) => s.length > n ? s.slice(0, n - 1) + "\u2026" : s;
function enabled() {
  return overridden || process.env.NODE_ENV !== "test";
}
async function deliver(user, msg) {
  if (!enabled()) return;
  const firstName = user.name.split(" ")[0] || "Devotee";
  const body = `Namaste ${firstName},

${msg.text}`;
  try {
    await transports.email({ toEmail: user.email, subject: msg.subject, text: body, name: firstName });
  } catch (err) {
    console.warn(`[notify] email to ${user.email} failed: ${err?.message}`);
  }
  if (msg.whatsapp && user.phone && (overridden || whatsappConfigured())) {
    try {
      const r = await transports.whatsapp({ toPhone: user.phone, template: msg.whatsapp.template, vars: [firstName, ...msg.whatsapp.vars] });
      if (!r.success) console.warn(`[notify] WhatsApp to ${user.phone} not sent: ${r.error}`);
    } catch (err) {
      console.warn(`[notify] WhatsApp to ${user.phone} failed: ${err?.message}`);
    }
  }
  if (msg.sms) {
    const templateId = (process.env[msg.sms.template] || "").trim();
    if (templateId && user.phone) {
      const vars = {};
      msg.sms.vars.forEach((v, i) => vars[`var${i + 1}`] = short(v));
      try {
        const r = await transports.sms({ toPhone: user.phone, templateId, vars });
        if (!r.success) console.warn(`[notify] SMS to ${user.phone} not sent: ${r.error}`);
      } catch (err) {
        console.warn(`[notify] SMS to ${user.phone} failed: ${err?.message}`);
      }
    }
  }
}
async function notifyUsersNow(userIds, msg) {
  if (!enabled() || !userIds.length) return;
  try {
    const users = await prisma.user.findMany({
      where: { id: { in: [...new Set(userIds)] }, isActive: true },
      select: { id: true, email: true, phone: true, name: true }
    });
    await Promise.all(users.map((u) => deliver(u, msg)));
  } catch (err) {
    console.warn("[notify] could not look up recipients:", err?.message);
  }
}
async function notifySuperAdminsNow(msg) {
  if (!enabled()) return;
  try {
    const admins = await prisma.user.findMany({ where: { role: "SUPER_ADMIN", isActive: true }, select: { id: true } });
    await notifyUsersNow(admins.map((a) => a.id), msg);
  } catch (err) {
    console.warn("[notify] could not look up super admins:", err?.message);
  }
}
async function notifyGosalaTeamNow(gosalaId, msg) {
  if (!enabled()) return;
  try {
    const gosala = await prisma.gosala.findUnique({
      where: { id: gosalaId },
      select: { adminId: true, managers: { where: { status: "Active" }, select: { userId: true } } }
    });
    if (!gosala) return;
    const ids = [gosala.adminId, ...gosala.managers.map((m) => m.userId)].filter(Boolean);
    await notifyUsersNow(ids, msg);
  } catch (err) {
    console.warn("[notify] could not look up gaushala team:", err?.message);
  }
}
var pending = /* @__PURE__ */ new Set();
function track(p) {
  pending.add(p);
  const done = () => pending.delete(p);
  p.then(done, done);
  return p;
}
async function flushNotifications(timeoutMs = 8e3) {
  if (!pending.size) return;
  await Promise.race([Promise.allSettled([...pending]), new Promise((r) => setTimeout(r, timeoutMs))]);
}
var notifyUsers = (userIds, msg) => track(notifyUsersNow(userIds, msg));
var notifySuperAdmins = (msg) => track(notifySuperAdminsNow(msg));
var notifyGosalaTeam = (gosalaId, msg) => track(notifyGosalaTeamNow(gosalaId, msg));
function bookingInfo(b) {
  return {
    id: b.id,
    animal: b.animalName,
    gosala: b.gosalaName,
    date: b.bookingDate,
    time: `${b.startTime}${b.endTime ? ` \u2013 ${b.endTime}` : ""}`,
    customer: b.customerName,
    total: typeof b.totalAmount === "number" ? b.totalAmount : void 0
  };
}
var messages = {
  bookingPlaced: (b) => ({
    subject: `Booking ${b.id} received`,
    text: `Your payment${b.total ? ` of \u20B9${b.total.toLocaleString("en-IN")}` : ""} was received and booking ${b.id} for ${b.animal} at ${b.gosala} on ${b.date}, ${b.time} is now with the gaushala manager for confirmation. We will tell you as soon as it is confirmed.`,
    sms: { template: "MSG91_TEMPLATE_BOOKING_PLACED", vars: [b.id, b.animal, b.date] },
    whatsapp: { template: "gomaa_booking_placed", vars: [b.id, b.animal, b.date] }
  }),
  bookingNeedsReview: (b) => ({
    subject: `New booking to review: ${b.animal} on ${b.date}`,
    text: `${b.customer || "A devotee"} booked ${b.animal} at ${b.gosala} on ${b.date}, ${b.time}${b.total ? ` (\u20B9${b.total.toLocaleString("en-IN")})` : ""}. Booking ${b.id} is paid and waiting for your review.`,
    sms: { template: "MSG91_TEMPLATE_BOOKING_REVIEW", vars: [b.id, b.animal, b.date] },
    whatsapp: { template: "gomaa_new_booking_review", vars: [b.id, b.animal] }
  }),
  bookingManagerDecided: (b, confirmed, remark) => ({
    subject: `Booking ${b.id}: ${confirmed ? "feasibility confirmed" : "declined"}`,
    text: confirmed ? `The manager confirmed feasibility for ${b.animal} on ${b.date}, ${b.time}. Booking ${b.id} now needs the operations admin's approval.` : `Booking ${b.id} for ${b.animal} on ${b.date} was declined by the manager${remark ? `: ${remark}` : ""}. The payment will be refunded.`
  }),
  bookingConfirmed: (b) => ({
    subject: `Booking ${b.id} confirmed`,
    text: `Your booking ${b.id} for ${b.animal} at ${b.gosala} on ${b.date}, ${b.time} is confirmed. You can follow it live under Track in the GOMAA app.`,
    sms: { template: "MSG91_TEMPLATE_BOOKING_CONFIRMED", vars: [b.id, b.animal, b.date] },
    whatsapp: { template: "gomaa_booking_confirmed", vars: [b.id, b.gosala] }
  }),
  bookingRejected: (b, remark) => ({
    subject: `Booking ${b.id} could not be confirmed`,
    text: `We are sorry: booking ${b.id} for ${b.animal} on ${b.date} could not be confirmed${remark ? ` (${remark})` : ""}. Your payment will be refunded to the original payment method.`,
    sms: { template: "MSG91_TEMPLATE_BOOKING_REJECTED", vars: [b.id] },
    whatsapp: { template: "gomaa_booking_rejected", vars: [b.id] }
  }),
  earningsReleased: (amountPaise, bookingId, gosala) => ({
    subject: `${inr(amountPaise)} added to your wallet`,
    text: `${inr(amountPaise)} from booking ${bookingId} at ${gosala} has been approved and added to your GOMAA wallet. You can withdraw it from My Wallet.`,
    sms: { template: "MSG91_TEMPLATE_EARNINGS", vars: [inr(amountPaise).replace("\u20B9", ""), bookingId] },
    whatsapp: { template: "gomaa_earnings_added", vars: [inr(amountPaise).replace("\u20B9", "").replace(/,/g, ""), bookingId] }
  }),
  readyForApproval: (count, totalPaise) => ({
    subject: `${count} booking${count === 1 ? "" : "s"} ready for your approval`,
    text: `${count} paid booking${count === 1 ? " has" : "s have"} passed the 2-day wait (${inr(totalPaise)} in escrow). Open Treasury & Wallets to approve and release ${count === 1 ? "it" : "them"}.`
  }),
  splitRequested: (who, gosala, from, to, reason) => ({
    subject: `Manager share change waiting: ${gosala}`,
    text: `${who} asks to change the manager's share at ${gosala} from ${from}% to ${to}%.${reason ? `

Reason: ${reason}` : ""}

Open Treasury & Wallets to approve or decline. Nothing changes until you decide.`
  }),
  splitDecided: (gosala, to, approved, note) => ({
    subject: `Manager share change ${approved ? "approved" : "declined"}: ${gosala}`,
    text: approved ? `The Super Admin approved the manager share at ${gosala} at ${to}%. It applies to bookings paid from now on.${note ? `

Note: ${note}` : ""}` : `The Super Admin declined your request to set the manager share at ${gosala} to ${to}%. The earlier percentage stays.${note ? `

Note: ${note}` : ""}`
  }),
  withdrawalPaid: (amountPaise, account, utr) => ({
    subject: `Withdrawal of ${inr(amountPaise)} sent`,
    text: `${inr(amountPaise)} was sent to ${account}.${utr ? `

Bank reference (UTR): ${utr}` : ""}

It normally shows in your account within minutes. If you did not make this withdrawal, tell the Super Admin straight away.`,
    sms: { template: "MSG91_TEMPLATE_WITHDRAWAL_PAID", vars: [inr(amountPaise).replace("\u20B9", ""), account, utr || "pending"] },
    whatsapp: { template: "gomaa_withdrawal_status", vars: [inr(amountPaise).replace("\u20B9", "").replace(/,/g, ""), "paid"] }
  }),
  withdrawalFailed: (amountPaise, reason) => ({
    subject: `Withdrawal of ${inr(amountPaise)} failed`,
    text: `Your withdrawal of ${inr(amountPaise)} could not be completed${reason ? ` (${reason})` : ""}. The full amount has been returned to your GOMAA wallet. You can try again or choose another account.`,
    sms: { template: "MSG91_TEMPLATE_WITHDRAWAL_FAILED", vars: [inr(amountPaise).replace("\u20B9", "")] },
    whatsapp: { template: "gomaa_withdrawal_status", vars: [inr(amountPaise).replace("\u20B9", "").replace(/,/g, ""), "failed and returned to your wallet"] }
  }),
  payoutAccountChanged: (added, label) => ({
    subject: `Payout account ${added ? "added" : "removed"}`,
    text: `A payout account (${label}) was ${added ? "added to" : "removed from"} your GOMAA wallet.${added ? "\n\nFor your safety a new account may need a waiting period before it can receive money." : ""}

If this was not you, contact the Super Admin straight away and change your password.`,
    sms: { template: "MSG91_TEMPLATE_PAYOUT_ACCOUNT", vars: [added ? "added" : "removed"] }
  })
};

// server/services/hubService.ts
import { randomUUID } from "node:crypto";
import fs from "fs";
import path from "path";
var CUSTOM_HUBS_FILE = path.resolve(process.cwd(), "server/data/custom_hubs.json");
var BASELINE_INDIAN_HUBS = [
  // --- TELANGANA ---
  {
    id: "hub-hyd-central",
    state: "Telangana",
    city: "Hyderabad",
    name: "Hyderabad Central (Banjara Hills / Jubilee Hills)",
    zone: "Central",
    lat: 17.4156,
    lng: 78.4358,
    defaultMaxRadiusKm: 35,
    pincodePrefixes: ["500034", "500033", "500082"],
    isFeatured: true
  },
  {
    id: "hub-hyd-west",
    state: "Telangana",
    city: "Hyderabad",
    name: "Cyberabad / Gachibowli (HITEC City)",
    zone: "West",
    lat: 17.4401,
    lng: 78.3489,
    defaultMaxRadiusKm: 35,
    pincodePrefixes: ["500032", "500081", "500084"],
    isFeatured: true
  },
  {
    id: "hub-hyd-southwest",
    state: "Telangana",
    city: "Hyderabad",
    name: "Narsingi / Gandipet (Outer Ring Road)",
    zone: "South",
    lat: 17.3753,
    lng: 78.3615,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["500075", "500089"],
    isFeatured: true
  },
  {
    id: "hub-hyd-secunderabad",
    state: "Telangana",
    city: "Secunderabad",
    name: "Secunderabad / Cantonment (Kompally)",
    zone: "North",
    lat: 17.4399,
    lng: 78.4983,
    defaultMaxRadiusKm: 35,
    pincodePrefixes: ["500003", "500010", "500014"],
    isFeatured: true
  },
  {
    id: "hub-warangal",
    state: "Telangana",
    city: "Warangal",
    name: "Warangal & Hanamkonda Heritage Belt",
    zone: "Central",
    lat: 17.9689,
    lng: 79.5941,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["506001", "506002"]
  },
  // --- ANDHRA PRADESH ---
  {
    id: "hub-vijayawada",
    state: "Andhra Pradesh",
    city: "Vijayawada",
    name: "Vijayawada & Amaravati Capital Belt (Krishna Valley)",
    zone: "East",
    lat: 16.5062,
    lng: 80.648,
    defaultMaxRadiusKm: 45,
    pincodePrefixes: ["520001", "520010"],
    isFeatured: true
  },
  {
    id: "hub-tirupati",
    state: "Andhra Pradesh",
    city: "Tirupati",
    name: "Tirupati & Alipiri Foothills (Sri Venkateswara Sanctuary)",
    zone: "South",
    lat: 13.6288,
    lng: 79.4192,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["517501", "517507"],
    isFeatured: true
  },
  {
    id: "hub-visakhapatnam",
    state: "Andhra Pradesh",
    city: "Visakhapatnam",
    name: "Visakhapatnam Coastal Sanctuary Corridor",
    zone: "East",
    lat: 17.6868,
    lng: 83.2185,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["530001", "530017"]
  },
  // --- MAHARASHTRA ---
  {
    id: "hub-pune-central",
    state: "Maharashtra",
    city: "Pune",
    name: "Pune & Pimpri-Chinchwad (Mulshi / Alandi Belt)",
    zone: "Central",
    lat: 18.5204,
    lng: 73.8567,
    defaultMaxRadiusKm: 45,
    pincodePrefixes: ["411001", "411038"],
    isFeatured: true
  },
  {
    id: "hub-mumbai-suburbs",
    state: "Maharashtra",
    city: "Mumbai",
    name: "Mumbai Western Suburbs (Borivali / Andheri)",
    zone: "West",
    lat: 19.2288,
    lng: 72.8541,
    defaultMaxRadiusKm: 35,
    pincodePrefixes: ["400092", "400053"],
    isFeatured: true
  },
  {
    id: "hub-nashik-panchavati",
    state: "Maharashtra",
    city: "Nashik",
    name: "Nashik & Trimbakeshwar (Panchavati / Godavari Valley)",
    zone: "North",
    lat: 19.9975,
    lng: 73.7898,
    defaultMaxRadiusKm: 45,
    pincodePrefixes: ["422001", "422003"],
    isFeatured: true
  },
  // --- KARNATAKA ---
  {
    id: "hub-blr-south",
    state: "Karnataka",
    city: "Bengaluru",
    name: "Bengaluru South (Kanakapura Rd / Jayanagar)",
    zone: "South",
    lat: 12.8716,
    lng: 77.5446,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["560062", "560041"],
    isFeatured: true
  },
  {
    id: "hub-blr-east",
    state: "Karnataka",
    city: "Bengaluru",
    name: "Bengaluru East (Whitefield / Indiranagar)",
    zone: "East",
    lat: 12.9698,
    lng: 77.7499,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["560066", "560038"],
    isFeatured: true
  },
  {
    id: "hub-mysuru",
    state: "Karnataka",
    city: "Mysuru",
    name: "Mysuru Chamundi Heritage Foothills",
    zone: "South",
    lat: 12.2958,
    lng: 76.6394,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["570001", "570010"]
  },
  // --- GUJARAT ---
  {
    id: "hub-ahmedabad-central",
    state: "Gujarat",
    city: "Ahmedabad",
    name: "Ahmedabad & Gandhinagar (Sabarmati Corridor)",
    zone: "Central",
    lat: 23.0225,
    lng: 72.5714,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["380001", "380015"],
    isFeatured: true
  },
  {
    id: "hub-surat",
    state: "Gujarat",
    city: "Surat",
    name: "Surat & Tapi River Goseva Sanctuary",
    zone: "South",
    lat: 21.1702,
    lng: 72.8311,
    defaultMaxRadiusKm: 35,
    pincodePrefixes: ["395001", "395007"]
  },
  // --- NORTH INDIA (DELHI NCR & UTTAR PRADESH) ---
  {
    id: "hub-delhi-gurgaon",
    state: "Delhi NCR",
    city: "Delhi NCR",
    name: "South Delhi & Gurugram Aravalli Belt",
    zone: "North",
    lat: 28.4595,
    lng: 77.0266,
    defaultMaxRadiusKm: 45,
    pincodePrefixes: ["122001", "110030"],
    isFeatured: true
  },
  {
    id: "hub-vrindavan-mathura",
    state: "Uttar Pradesh",
    city: "Mathura",
    name: "Vrindavan & Govardhan Sacred Braj Corridor",
    zone: "North",
    lat: 27.5806,
    lng: 77.7006,
    defaultMaxRadiusKm: 50,
    pincodePrefixes: ["281121", "281502"],
    isFeatured: true
  },
  {
    id: "hub-varanasi-kashi",
    state: "Uttar Pradesh",
    city: "Varanasi",
    name: "Varanasi (Kashi Sacred Ganga Gaushala Zone)",
    zone: "North",
    lat: 25.3176,
    lng: 82.9739,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["221001", "221005"],
    isFeatured: true
  },
  // --- RAJASTHAN ---
  {
    id: "hub-jaipur",
    state: "Rajasthan",
    city: "Jaipur",
    name: "Jaipur & Amer Divine Heritage Belt",
    zone: "West",
    lat: 26.9124,
    lng: 75.7873,
    defaultMaxRadiusKm: 45,
    pincodePrefixes: ["302001", "302015"],
    isFeatured: true
  },
  // --- TAMIL NADU ---
  {
    id: "hub-chennai",
    state: "Tamil Nadu",
    city: "Chennai",
    name: "Chennai & Kanchipuram Temple Sanctuary Belt",
    zone: "South",
    lat: 13.0827,
    lng: 80.2707,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["600001", "600028"],
    isFeatured: true
  },
  {
    id: "hub-coimbatore",
    state: "Tamil Nadu",
    city: "Coimbatore",
    name: "Coimbatore Western Ghats Foothills",
    zone: "South",
    lat: 11.0168,
    lng: 76.9558,
    defaultMaxRadiusKm: 40,
    pincodePrefixes: ["641001", "641018"]
  }
];
function hubKey(hub) {
  return [hub.state, hub.city, hub.name].map((part) => part.trim().toLowerCase()).join("::");
}
async function getAllOperationalHubs(db = prisma) {
  const records = await db.operationalHubRecord.findMany();
  const stored = records.map((row) => ({ ...row.data, id: row.id }));
  const legacy = fs.existsSync(CUSTOM_HUBS_FILE) ? JSON.parse(fs.readFileSync(CUSTOM_HUBS_FILE, "utf8")) : [];
  const combined = new Map([...BASELINE_INDIAN_HUBS, ...legacy].map((hub) => [hubKey(hub), hub]));
  for (const hub of stored) combined.set(hubKey(hub), hub);
  return [...combined.values()];
}
async function createOperationalHub(payload) {
  const cleanState = (payload.state || "").trim();
  const cleanCity = (payload.city || "").trim();
  const cleanName = (payload.name || "").trim();
  if (!cleanState) {
    throw new Error("State is required to register an operational hub.");
  }
  if (!cleanCity) {
    throw new Error("City / District name is required.");
  }
  if (!cleanName) {
    throw new Error("Hub / Sanctuary belt name is required.");
  }
  const lat = Number(payload.lat);
  const lng = Number(payload.lng);
  if (isNaN(lat) || isNaN(lng) || lat < 6 || lat > 38 || lng < 68 || lng > 98) {
    throw new Error("Valid geographic coordinates within India are required.");
  }
  let zone = payload.zone || "Central";
  const sLower = cleanState.toLowerCase();
  if (sLower.includes("karnataka") || sLower.includes("tamil") || sLower.includes("kerala") || sLower.includes("andhra") || sLower.includes("telangana")) {
    zone = "South";
  } else if (sLower.includes("delhi") || sLower.includes("uttar") || sLower.includes("punjab") || sLower.includes("haryana")) {
    zone = "North";
  } else if (sLower.includes("maharashtra") || sLower.includes("gujarat") || sLower.includes("rajasthan") || sLower.includes("goa")) {
    zone = "West";
  } else if (sLower.includes("bengal") || sLower.includes("odisha") || sLower.includes("bihar") || sLower.includes("assam")) {
    zone = "East";
  }
  const newHub = {
    id: `hub-custom-${randomUUID()}`,
    state: cleanState,
    city: cleanCity,
    name: cleanName,
    zone,
    lat,
    lng,
    defaultMaxRadiusKm: Math.max(10, Math.min(150, Number(payload.defaultMaxRadiusKm) || 35)),
    pincodePrefixes: Array.isArray(payload.pincodePrefixes) ? payload.pincodePrefixes.filter(Boolean) : [],
    isCustom: true,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  const row = await prisma.operationalHubRecord.upsert({
    where: { key: hubKey(newHub) },
    update: {},
    create: { id: newHub.id, key: hubKey(newHub), data: JSON.parse(JSON.stringify(newHub)) }
  });
  return { ...row.data, id: row.id };
}
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 10) / 10;
}
async function findNearestOperationalHub(lat, lng, hubs) {
  const allHubs = hubs ?? await getAllOperationalHubs();
  let closest = allHubs[0];
  let minDist = Infinity;
  for (const h of allHubs) {
    const d = haversineKm(lat, lng, h.lat, h.lng);
    if (d < minDist) {
      minDist = d;
      closest = h;
    }
  }
  return { hub: closest, distanceKm: minDist };
}

// server/services/regionalService.ts
import fs2 from "fs";
import path2 from "path";

// src/data/indiaGeoData.ts
var INDIA_STATES_AND_DISTRICTS = [
  // --- 28 STATES ---
  {
    state: "Andhra Pradesh",
    defaultZone: "South",
    districts: [
      "Alluri Sitharama Raju",
      "Anakapalli",
      "Ananthapuramu",
      "Annamayya",
      "Bapatla",
      "Chittoor",
      "Dr. B.R. Ambedkar Konaseema",
      "East Godavari",
      "Eluru",
      "Guntur",
      "Kakinada",
      "Krishna",
      "Kurnool",
      "Nandyal",
      "NTR (Vijayawada)",
      "Palnadu",
      "Parvathipuram Manyam",
      "Prakasam",
      "Sri Potti Sriramulu Nellore",
      "Sri Sathya Sai",
      "Srikakulam",
      "Tirupati",
      "Visakhapatnam",
      "Vizianagaram",
      "West Godavari",
      "YSR Kadapa"
    ]
  },
  {
    state: "Arunachal Pradesh",
    defaultZone: "East",
    districts: [
      "Anjaw",
      "Changlang",
      "Dibang Valley",
      "East Kameng",
      "East Siang",
      "Itanagar Capital Complex",
      "Kamle",
      "Kra Daadi",
      "Kurung Kumey",
      "Lepa Rada",
      "Lohit",
      "Longding",
      "Lower Dibang Valley",
      "Lower Siang",
      "Lower Subansiri",
      "Namsai",
      "Pakke Kessang",
      "Papum Pare",
      "Shi Yomi",
      "Siang",
      "Tawang",
      "Tirap",
      "Upper Siang",
      "Upper Subansiri",
      "West Kameng",
      "West Siang"
    ]
  },
  {
    state: "Assam",
    defaultZone: "East",
    districts: [
      "Bajali",
      "Baksa",
      "Barpeta",
      "Biswanath",
      "Bongaigaon",
      "Cachar",
      "Charaideo",
      "Chirang",
      "Darrang",
      "Dhemaji",
      "Dhubri",
      "Dibrugarh",
      "Dima Hasao",
      "Goalpara",
      "Golaghat",
      "Hailakandi",
      "Hojai",
      "Jorhat",
      "Kamrup",
      "Kamrup Metropolitan (Guwahati)",
      "Karbi Anglong",
      "Karimganj",
      "Kokrajhar",
      "Lakhimpur",
      "Majuli",
      "Morigaon",
      "Nagaon",
      "Nalbari",
      "Sivasagar",
      "Sonitpur",
      "South Salmara-Mankachar",
      "Tamulpur",
      "Tinsukia",
      "Udalguri",
      "West Karbi Anglong"
    ]
  },
  {
    state: "Bihar",
    defaultZone: "East",
    districts: [
      "Araria",
      "Arwal",
      "Aurangabad",
      "Banka",
      "Begusarai",
      "Bhagalpur",
      "Bhojpur",
      "Buxar",
      "Darbhanga",
      "East Champaran (Motihari)",
      "Gaya",
      "Gopalganj",
      "Jamui",
      "Jehanabad",
      "Kaimur (Bhabua)",
      "Katihar",
      "Khagaria",
      "Kishanganj",
      "Lakhisarai",
      "Madhepura",
      "Madhubani",
      "Munger",
      "Muzaffarpur",
      "Nalanda",
      "Nawada",
      "Patna",
      "Purnia",
      "Rohtas (Sasaram)",
      "Saharsa",
      "Samastipur",
      "Saran (Chhapra)",
      "Sheikhpura",
      "Sheohar",
      "Sitamarhi",
      "Siwan",
      "Supaul",
      "Vaishali",
      "West Champaran (Bettiah)"
    ]
  },
  {
    state: "Chhattisgarh",
    defaultZone: "Central",
    districts: [
      "Balod",
      "Baloda Bazar",
      "Balrampur",
      "Bastar (Jagdalpur)",
      "Bemetara",
      "Bijapur",
      "Bilaspur",
      "Dantewada",
      "Dhamtari",
      "Durg",
      "Gariaband",
      "Gaurela-Pendra-Marwahi",
      "Janjgir-Champa",
      "Jashpur",
      "Kabirdham (Kawardha)",
      "Kanker",
      "Khairagarh-Chhuikhadan-Gandai",
      "Kondagaon",
      "Korba",
      "Koriya",
      "Mahasamund",
      "Manendragarh-Chirmiri-Bharatpur",
      "Mohla-Manpur-Ambagarh Chowki",
      "Mungeli",
      "Narayanpur",
      "Raigarh",
      "Raipur",
      "Rajnandgaon",
      "Sakti",
      "Sarangarh-Bilaigarh",
      "Sukma",
      "Surajpur",
      "Surguja (Ambikapur)"
    ]
  },
  {
    state: "Goa",
    defaultZone: "West",
    districts: ["North Goa (Panaji)", "South Goa (Margao)"]
  },
  {
    state: "Gujarat",
    defaultZone: "West",
    districts: [
      "Ahmedabad",
      "Amreli",
      "Anand",
      "Aravalli",
      "Banaskantha (Palanpur)",
      "Bharuch",
      "Bhavnagar",
      "Botad",
      "Chhota Udaipur",
      "Dahod",
      "Dang (Ahwa)",
      "Devbhoomi Dwarka",
      "Gandhinagar",
      "Gir Somnath (Veraval)",
      "Jamnagar",
      "Junagadh",
      "Kheda (Nadiad)",
      "Kutch (Bhuj)",
      "Mahisagar",
      "Mehsana",
      "Morbi",
      "Narmada (Rajpipla)",
      "Navsari",
      "Panchmahal (Godhra)",
      "Patan",
      "Porbandar",
      "Rajkot",
      "Sabarkantha (Himmatnagar)",
      "Surat",
      "Surendranagar",
      "Tapi (Vyara)",
      "Vadodara",
      "Valsad"
    ]
  },
  {
    state: "Haryana",
    defaultZone: "North",
    districts: [
      "Ambala",
      "Bhiwani",
      "Charkhi Dadri",
      "Faridabad",
      "Fatehabad",
      "Gurugram",
      "Hisar",
      "Jhajjar",
      "Jind",
      "Kaithal",
      "Karnal",
      "Kurukshetra",
      "Mahendragarh",
      "Nuh",
      "Palwal",
      "Panchkula",
      "Panipat",
      "Rewari",
      "Rohtak",
      "Sirsa",
      "Sonipat",
      "Yamunanagar"
    ]
  },
  {
    state: "Himachal Pradesh",
    defaultZone: "North",
    districts: [
      "Bilaspur",
      "Chamba",
      "Hamirpur",
      "Kangra (Dharamshala)",
      "Kinnaur",
      "Kullu",
      "Lahaul and Spiti",
      "Mandi",
      "Shimla",
      "Sirmaur",
      "Solan",
      "Una"
    ]
  },
  {
    state: "Jharkhand",
    defaultZone: "East",
    districts: [
      "Bokaro",
      "Chatra",
      "Deoghar",
      "Dhanbad",
      "Dumka",
      "East Singhbhum (Jamshedpur)",
      "Garhwa",
      "Giridih",
      "Godda",
      "Gumla",
      "Hazaribagh",
      "Jamtara",
      "Khunti",
      "Koderma",
      "Latehar",
      "Lohardaga",
      "Pakur",
      "Palamu (Daltonganj)",
      "Ramgarh",
      "Ranchi",
      "Sahibganj",
      "Seraikela Kharsawan",
      "Simdega",
      "West Singhbhum (Chaibasa)"
    ]
  },
  {
    state: "Karnataka",
    defaultZone: "South",
    districts: [
      "Bagalkote",
      "Ballari",
      "Belagavi",
      "Bengaluru Rural",
      "Bengaluru Urban",
      "Bidar",
      "Chamarajanagara",
      "Chikkaballapura",
      "Chikkamagaluru",
      "Chitradurga",
      "Dakshina Kannada (Mangaluru)",
      "Davanagere",
      "Dharwad (Hubballi)",
      "Gadag",
      "Hassan",
      "Haveri",
      "Kalaburagi (Gulbarga)",
      "Kodagu (Madikeri)",
      "Kolar",
      "Koppal",
      "Mandya",
      "Mysuru",
      "Raichur",
      "Ramanagara",
      "Shivamogga",
      "Tumakuru",
      "Udupi",
      "Uttara Kannada (Karwar)",
      "Vijayapura (Bijapur)",
      "Vijayanagara",
      "Yadgir"
    ]
  },
  {
    state: "Kerala",
    defaultZone: "South",
    districts: [
      "Alappuzha",
      "Ernakulam (Kochi)",
      "Idukki",
      "Kannur",
      "Kasaragod",
      "Kollam",
      "Kottayam",
      "Kozhikode",
      "Malappuram",
      "Palakkad",
      "Pathanamthitta",
      "Thiruvananthapuram",
      "Thrissur",
      "Wayanad"
    ]
  },
  {
    state: "Madhya Pradesh",
    defaultZone: "Central",
    districts: [
      "Agar Malwa",
      "Alirajpur",
      "Anuppur",
      "Ashoknagar",
      "Balaghat",
      "Barwani",
      "Betul",
      "Bhind",
      "Bhopal",
      "Burhanpur",
      "Chhatarpur",
      "Chhindwara",
      "Damoh",
      "Datia",
      "Dewas",
      "Dhar",
      "Dindori",
      "Guna",
      "Gwalior",
      "Harda",
      "Hoshangabad (Narmadapuram)",
      "Indore",
      "Jabalpur",
      "Jhabua",
      "Katni",
      "Khandwa",
      "Khargone",
      "Maihar",
      "Mandla",
      "Mandsaur",
      "Mauganj",
      "Morena",
      "Narsinghpur",
      "Neemuch",
      "Niwari",
      "Pandhurna",
      "Panna",
      "Raisen",
      "Rajgarh",
      "Ratlam",
      "Rewa",
      "Sagar",
      "Satna",
      "Sehore",
      "Seoni",
      "Shahdol",
      "Shajapur",
      "Sheopur",
      "Shivpuri",
      "Sidhi",
      "Singrauli",
      "Tikamgarh",
      "Ujjain",
      "Umaria",
      "Vidisha"
    ]
  },
  {
    state: "Maharashtra",
    defaultZone: "West",
    districts: [
      "Ahmednagar (Ahilyanagar)",
      "Akola",
      "Amravati",
      "Beed",
      "Bhandara",
      "Buldhana",
      "Chandrapur",
      "Chhatrapati Sambhajinagar (Aurangabad)",
      "Dharashiv (Osmanabad)",
      "Dhule",
      "Gadchiroli",
      "Gondia",
      "Hingoli",
      "Jalgaon",
      "Jalna",
      "Kolhapur",
      "Latur",
      "Mumbai City",
      "Mumbai Suburban",
      "Nagpur",
      "Nanded",
      "Nandurbar",
      "Nashik",
      "Palghar",
      "Parbhani",
      "Pune",
      "Raigad (Alibag)",
      "Ratnagiri",
      "Sangli",
      "Satara",
      "Sindhudurg",
      "Solapur",
      "Thane",
      "Wardha",
      "Washim",
      "Yavatmal"
    ]
  },
  {
    state: "Manipur",
    defaultZone: "East",
    districts: [
      "Bishnupur",
      "Chandel",
      "Churachandpur",
      "Imphal East",
      "Imphal West",
      "Jiribam",
      "Kakching",
      "Kamjong",
      "Kangpokpi",
      "Noney",
      "Pherzawl",
      "Senapati",
      "Tamenglong",
      "Tengnoupal",
      "Thoubal",
      "Ukhrul"
    ]
  },
  {
    state: "Meghalaya",
    defaultZone: "East",
    districts: [
      "East Garo Hills",
      "East Jaintia Hills",
      "East Khasi Hills (Shillong)",
      "Eastern West Khasi Hills",
      "North Garo Hills",
      "Ri Bhoi",
      "South Garo Hills",
      "South West Garo Hills",
      "South West Khasi Hills",
      "West Garo Hills",
      "West Jaintia Hills",
      "West Khasi Hills"
    ]
  },
  {
    state: "Mizoram",
    defaultZone: "East",
    districts: [
      "Aizawl",
      "Champhai",
      "Hnahthial",
      "Khawzawl",
      "Kolasib",
      "Lawngtlai",
      "Lunglei",
      "Mamit",
      "Saiha",
      "Saitual",
      "Serchhip"
    ]
  },
  {
    state: "Nagaland",
    defaultZone: "East",
    districts: [
      "Ch\xFCmoukedima",
      "Dimapur",
      "Kiphire",
      "Kohima",
      "Longleng",
      "Mokokchung",
      "Mon",
      "Niuland",
      "Noklak",
      "Peren",
      "Phek",
      "Shamator",
      "Tseminy\xFC",
      "Tuensang",
      "Wokha",
      "Zunheboto"
    ]
  },
  {
    state: "Odisha",
    defaultZone: "East",
    districts: [
      "Angul",
      "Balangir",
      "Balasore",
      "Bargarh",
      "Bhadrak",
      "Boudh",
      "Cuttack",
      "Deogarh",
      "Dhenkanal",
      "Gajapati",
      "Ganjam",
      "Jagatsinghpur",
      "Jajpur",
      "Jharsuguda",
      "Kalahandi",
      "Kandhamal",
      "Kendrapara",
      "Kendujhar (Keonjhar)",
      "Khordha (Bhubaneswar)",
      "Koraput",
      "Malkangiri",
      "Mayurbhanj",
      "Nabarangpur",
      "Nayagarh",
      "Nuapada",
      "Puri (Shri Jagannath Dham)",
      "Rayagada",
      "Sambalpur",
      "Subarnapur (Sonepur)",
      "Sundargarh"
    ]
  },
  {
    state: "Punjab",
    defaultZone: "North",
    districts: [
      "Amritsar",
      "Barnala",
      "Bathinda",
      "Faridkot",
      "Fatehgarh Sahib",
      "Fazilka",
      "Ferozepur",
      "Gurdaspur",
      "Hoshiarpur",
      "Jalandhar",
      "Kapurthala",
      "Ludhiana",
      "Malerkotla",
      "Mansa",
      "Moga",
      "Pathankot",
      "Patiala",
      "Rupnagar",
      "Sahibzada Ajit Singh Nagar (Mohali)",
      "Sangrur",
      "Shahid Bhagat Singh Nagar (Nawanshahr)",
      "Sri Muktsar Sahib",
      "Tarn Taran"
    ]
  },
  {
    state: "Rajasthan",
    defaultZone: "West",
    districts: [
      "Ajmer (Pushkar)",
      "Alwar",
      "Anupgarh",
      "Balotra",
      "Banswara",
      "Baran",
      "Barmer",
      "Beawar",
      "Bharatpur",
      "Bhilwara",
      "Bikaner",
      "Bundi",
      "Chittorgarh",
      "Churu",
      "Dausa",
      "Deeg",
      "Dholpur",
      "Didwana-Kuchaman",
      "Dudu",
      "Dungarpur",
      "Ganganagar",
      "Gangapur City",
      "Hanumangarh",
      "Jaipur",
      "Jaipur Rural",
      "Jaisalmer",
      "Jalore",
      "Jhalawar",
      "Jhunjhunu",
      "Jodhpur",
      "Jodhpur Rural",
      "Karauli",
      "Kekri",
      "Khairthal-Tijara",
      "Kota",
      "Kotputli-Behror",
      "Nagaur",
      "Neem Ka Thana",
      "Pali",
      "Phalodi",
      "Pratapgarh",
      "Rajsamand (Nathdwara)",
      "Salumbar",
      "Sanchore",
      "Sawai Madhopur",
      "Shahpura",
      "Sikar",
      "Sirohi",
      "Tonk",
      "Udaipur"
    ]
  },
  {
    state: "Sikkim",
    defaultZone: "East",
    districts: ["Gangtok", "Geyzing", "Mangan", "Namchi", "Pakyong", "Soreng"]
  },
  {
    state: "Tamil Nadu",
    defaultZone: "South",
    districts: [
      "Ariyalur",
      "Chengalpattu",
      "Chennai",
      "Coimbatore",
      "Cuddalore",
      "Dharmapuri",
      "Dindigul",
      "Erode",
      "Kallakurichi",
      "Kancheepuram",
      "Kanniyakumari",
      "Karur",
      "Krishnagiri",
      "Madurai",
      "Mayiladuthurai",
      "Nagapattinam",
      "Namakkal",
      "Perambalur",
      "Pudukkottai",
      "Ramanathapuram (Rameswaram)",
      "Ranipet",
      "Salem",
      "Sivaganga",
      "Tenkasi",
      "Thanjavur",
      "Theni",
      "Thoothukudi",
      "Tiruchirappalli (Srirangam)",
      "Tirunelveli",
      "Tirupathur",
      "Tiruppur",
      "Tiruvallur",
      "Tiruvannamalai",
      "Tiruvarur",
      "Vellore",
      "Viluppuram",
      "Virudhunagar"
    ]
  },
  {
    state: "Telangana",
    defaultZone: "South",
    districts: [
      "Adilabad",
      "Bhadradri Kothagudem",
      "Hanamkonda",
      "Hyderabad",
      "Jagtial",
      "Jangaon",
      "Jayashankar Bhupalpally",
      "Jogulamba Gadwal",
      "Kamareddy",
      "Karimnagar",
      "Khammam",
      "Kumuram Bheem Asifabad",
      "Mahabubabad",
      "Mahabubnagar",
      "Mancherial",
      "Medak",
      "Medchal-Malkajgiri",
      "Mulugu",
      "Nagarkurnool",
      "Nalgonda",
      "Narayanpet",
      "Nirmal",
      "Nizamabad",
      "Peddapalli",
      "Rajanna Sircilla",
      "Ranga Reddy",
      "Sangareddy",
      "Siddipet",
      "Suryapet",
      "Vikarabad",
      "Wanaparthy",
      "Warangal",
      "Yadadri Bhuvanagiri"
    ]
  },
  {
    state: "Tripura",
    defaultZone: "East",
    districts: [
      "Dhalai",
      "Gomati",
      "Khowai",
      "North Tripura",
      "Sepahijala",
      "South Tripura",
      "Unakoti",
      "West Tripura (Agartala)"
    ]
  },
  {
    state: "Uttar Pradesh",
    defaultZone: "North",
    districts: [
      "Agra",
      "Aligarh",
      "Ambedkar Nagar",
      "Amethi",
      "Amroha",
      "Auraiya",
      "Ayodhya (Sri Ram Janmabhoomi)",
      "Azamgarh",
      "Baghpat",
      "Bahraich",
      "Ballia",
      "Balrampur",
      "Banda",
      "Barabanki",
      "Bareilly",
      "Basti",
      "Bhadohi",
      "Bijnor",
      "Budaun",
      "Bulandshahr",
      "Chandauli",
      "Chitrakoot",
      "Deoria",
      "Etah",
      "Etawah",
      "Farrukhabad",
      "Fatehpur",
      "Firozabad",
      "Gautam Buddha Nagar (Noida / Greater Noida)",
      "Ghaziabad",
      "Ghazipur",
      "Gonda",
      "Gorakhpur",
      "Hamirpur",
      "Hapur",
      "Hardoi",
      "Hathras",
      "Jalaun",
      "Jaunpur",
      "Jhansi",
      "Kannauj",
      "Kanpur Dehat",
      "Kanpur Nagar",
      "Kasganj",
      "Kaushambi",
      "Kheri (Lakhimpur)",
      "Kushinagar",
      "Lalitpur",
      "Lucknow",
      "Maharajganj",
      "Mahoba",
      "Mainpuri",
      "Mathura (Vrindavan / Govardhan Dham)",
      "Mau",
      "Meerut",
      "Mirzapur (Vindhyachal)",
      "Moradabad",
      "Muzaffarnagar",
      "Pilibhit",
      "Pratapgarh",
      "Prayagraj (Triveni Sangam)",
      "Raebareli",
      "Rampur",
      "Saharanpur",
      "Sambhal",
      "Sant Kabir Nagar",
      "Shahjahanpur",
      "Shamli",
      "Shravasti",
      "Siddharthnagar",
      "Sitapur (Naimisharanya)",
      "Sonbhadra",
      "Sultanpur",
      "Unnao",
      "Varanasi (Kashi Vishwanath Dham)"
    ]
  },
  {
    state: "Uttarakhand",
    defaultZone: "North",
    districts: [
      "Almora",
      "Bageshwar",
      "Chamoli (Badrinath Dham)",
      "Champawat",
      "Dehradun (Rishikesh)",
      "Haridwar",
      "Nainital",
      "Pauri Garhwal",
      "Pithoragarh",
      "Rudraprayag (Kedarnath Dham)",
      "Tehri Garhwal",
      "Udham Singh Nagar",
      "Uttarkashi (Gangotri / Yamunotri)"
    ]
  },
  {
    state: "West Bengal",
    defaultZone: "East",
    districts: [
      "Alipurduar",
      "Bankura",
      "Birbhum (Mayapur & Tarapith)",
      "Cooch Behar",
      "Dakshin Dinajpur",
      "Darjeeling",
      "Hooghly",
      "Howrah",
      "Jalpaiguri",
      "Jhargram",
      "Kalimpong",
      "Kolkata",
      "Malda",
      "Murshidabad",
      "Nadia (Navadvip Dham)",
      "North 24 Parganas",
      "Paschim Bardhaman",
      "Paschim Medinipur",
      "Purba Bardhaman",
      "Purba Medinipur",
      "Purulia",
      "South 24 Parganas (Gangasagar)",
      "Uttar Dinajpur"
    ]
  },
  // --- 8 UNION TERRITORIES ---
  {
    state: "Delhi NCR",
    isUnionTerritory: true,
    defaultZone: "North",
    districts: [
      "Central Delhi",
      "East Delhi",
      "New Delhi",
      "North Delhi",
      "North East Delhi",
      "North West Delhi",
      "Shahdara",
      "South Delhi",
      "South East Delhi",
      "South West Delhi",
      "West Delhi",
      "Gurugram Zone",
      "Noida Zone",
      "Faridabad Zone",
      "Ghaziabad Zone"
    ]
  },
  {
    state: "Jammu & Kashmir",
    isUnionTerritory: true,
    defaultZone: "North",
    districts: [
      "Anantnag",
      "Bandipora",
      "Baramulla",
      "Budgam",
      "Doda",
      "Ganderbal",
      "Jammu",
      "Kathua",
      "Kishtwar",
      "Kulgam",
      "Kupwara",
      "Poonch",
      "Pulwama",
      "Rajouri",
      "Ramban",
      "Reasi (Mata Vaishno Devi)",
      "Samba",
      "Shopian",
      "Srinagar",
      "Udhampur"
    ]
  },
  {
    state: "Ladakh",
    isUnionTerritory: true,
    defaultZone: "North",
    districts: ["Leh", "Kargil"]
  },
  {
    state: "Chandigarh",
    isUnionTerritory: true,
    defaultZone: "North",
    districts: ["Chandigarh"]
  },
  {
    state: "Puducherry",
    isUnionTerritory: true,
    defaultZone: "South",
    districts: ["Puducherry", "Karaikal", "Mahe", "Yanam"]
  },
  {
    state: "Andaman & Nicobar Islands",
    isUnionTerritory: true,
    defaultZone: "South",
    districts: [
      "Nicobars",
      "North and Middle Andaman",
      "South Andaman (Port Blair)"
    ]
  },
  {
    state: "Dadra & Nagar Haveli and Daman & Diu",
    isUnionTerritory: true,
    defaultZone: "West",
    districts: ["Dadra and Nagar Haveli (Silvassa)", "Daman", "Diu"]
  },
  {
    state: "Lakshadweep",
    isUnionTerritory: true,
    defaultZone: "South",
    districts: ["Lakshadweep (Kavaratti)"]
  }
];
function getDefaultZoneForState(stateName) {
  if (!stateName) return "Central";
  const norm = stateName.trim().toLowerCase();
  const found = INDIA_STATES_AND_DISTRICTS.find(
    (s) => s.state.toLowerCase() === norm
  );
  return found?.defaultZone || "Central";
}

// server/services/regionalService.ts
import crypto6 from "node:crypto";
var CUSTOM_REGIONS_FILE = path2.resolve(
  process.cwd(),
  "server/data/custom_regions.json"
);
var MIGRATION_HISTORY_FILE = path2.resolve(
  process.cwd(),
  "server/data/migration_history.json"
);
function readLegacyFile(file) {
  if (!fs2.existsSync(file)) return [];
  const rows = JSON.parse(fs2.readFileSync(file, "utf8"));
  if (!Array.isArray(rows)) throw new Error("Invalid legacy operations data");
  return rows;
}
var districtKey = (state, district) => `${state.trim().toLowerCase()}::${district.trim().toLowerCase()}`;
async function saveRegion(db, region) {
  const data = JSON.parse(JSON.stringify(region));
  const row = await db.operationalRegionRecord.upsert({
    where: { districtKey: districtKey(region.state, region.district) },
    create: { id: region.id, districtKey: districtKey(region.state, region.district), data },
    update: { data }
  });
  return { ...region, id: row.id };
}
async function getAllOperationalRegions(db = prisma) {
  const stored = await db.operationalRegionRecord.findMany();
  const regionOverrides = stored.map((row) => ({ ...row.data, id: row.id }));
  const keys = new Set(stored.map((row) => row.districtKey));
  const legacy = readLegacyFile(CUSTOM_REGIONS_FILE).filter((region) => !keys.has(districtKey(region.state, region.district)));
  const baselineHubs = await getAllOperationalHubs(db);
  const baselineRegions = baselineHubs.map((h) => ({
    id: h.id,
    state: h.state,
    district: h.city,
    name: h.name,
    zone: h.zone,
    defaultMaxRadiusKm: h.defaultMaxRadiusKm || 35,
    pincodePrefixes: h.pincodePrefixes || [],
    assignedAdminId: h.assignedAdminId || null,
    assignedAdminName: h.assignedAdminName || null,
    assignedAdminEmail: h.assignedAdminEmail || null,
    assignedAdminPhone: h.assignedAdminPhone || null,
    status: h.status || "Active",
    createdAt: h.createdAt || "2026-01-01T00:00:00.000Z",
    isCustom: !!h.isCustom
  }));
  const combined = [...regionOverrides, ...legacy];
  for (const b of baselineRegions) {
    if (!combined.some((c) => c.id === b.id)) {
      combined.push(b);
    }
  }
  try {
    const opsAdmins = await db.user.findMany({
      where: { role: "OPERATIONS_ADMIN", isActive: true },
      select: { id: true, name: true, email: true, phone: true, metadata: true }
    });
    for (const r of combined) {
      if (!r.assignedAdminId && !keys.has(districtKey(r.state, r.district))) {
        const matchingAdmin = opsAdmins.find((a) => {
          const meta = metadataObject(a.metadata);
          return meta.assignedRegion?.id === r.id || meta.assignedRegion?.state === r.state && meta.assignedRegion?.district === r.district;
        });
        if (matchingAdmin) {
          r.assignedAdminId = matchingAdmin.id;
          r.assignedAdminName = matchingAdmin.name;
          r.assignedAdminEmail = matchingAdmin.email;
          r.assignedAdminPhone = matchingAdmin.phone;
        }
      }
    }
  } catch (e) {
  }
  const districtMap = /* @__PURE__ */ new Map();
  for (const r of combined) {
    const cleanState = (r.state || "").trim().toLowerCase();
    const cleanDistrict = (r.district || "").trim().toLowerCase();
    if (!cleanState || !cleanDistrict) continue;
    const key = `${cleanState}::${cleanDistrict}`;
    const existing = districtMap.get(key);
    if (!existing) {
      districtMap.set(key, r);
    } else if (!existing.assignedAdminId && r.assignedAdminId) {
      districtMap.set(key, r);
    } else if (r.assignedAdminId && r.assignedAt && (!existing.assignedAt || r.assignedAt > existing.assignedAt)) {
      districtMap.set(key, r);
    }
  }
  return Array.from(districtMap.values());
}
async function createOperationalRegion(payload) {
  const state = (payload.state || "").trim();
  const district = (payload.district || "").trim();
  if (!state || !district) throw new Error("State and district are required");
  return runLedgerTx(async (tx) => {
    const previous = (await getAllOperationalRegions(tx)).find((region2) => districtKey(region2.state, region2.district) === districtKey(state, district));
    const region = {
      id: previous?.id ?? `reg-${crypto6.randomUUID()}`,
      state,
      district,
      name: payload.name?.trim() || previous?.name || `${district} (${state}) Regional Belt`,
      zone: payload.zone ?? previous?.zone ?? getDefaultZoneForState(state),
      defaultMaxRadiusKm: Math.max(10, Math.min(150, Number(payload.defaultMaxRadiusKm) || previous?.defaultMaxRadiusKm || 35)),
      pincodePrefixes: payload.pincodePrefixes ?? previous?.pincodePrefixes ?? [],
      assignedAdminId: previous?.assignedAdminId ?? null,
      assignedAdminName: previous?.assignedAdminName ?? null,
      assignedAdminEmail: previous?.assignedAdminEmail ?? null,
      assignedAdminPhone: previous?.assignedAdminPhone ?? null,
      assignedAt: previous?.assignedAt ?? null,
      status: "Active",
      createdAt: previous?.createdAt ?? (/* @__PURE__ */ new Date()).toISOString(),
      isCustom: true
    };
    const saved = await saveRegion(tx, region);
    return payload.assignedAdminId ? assignRegionAdmin(saved.id, payload.assignedAdminId, tx) : saved;
  });
}
async function assignRegionAdmin(regionId, adminId, transaction) {
  const apply = async (tx) => {
    const region = (await getAllOperationalRegions(tx)).find((row) => row.id === regionId);
    if (!region) throw new Error("Operational region not found");
    const admin = adminId ? await tx.user.findUnique({ where: { id: adminId } }) : null;
    if (adminId && (!admin?.isActive || admin.role !== "OPERATIONS_ADMIN")) {
      throw new Error("Choose an active Operations Admin");
    }
    if (region.assignedAdminId && region.assignedAdminId !== adminId) {
      const previous = await tx.user.findUnique({ where: { id: region.assignedAdminId } });
      if (previous) {
        const previousMeta = metadataObject(previous.metadata);
        if (previousMeta.assignedRegion?.id === regionId) {
          const { assignedRegion, ...metadata } = previousMeta;
          await tx.user.update({ where: { id: previous.id }, data: { metadata } });
        }
      }
    }
    const saved = await saveRegion(tx, {
      ...region,
      isCustom: true,
      assignedAdminId: admin?.id ?? null,
      assignedAdminName: admin?.name ?? null,
      assignedAdminEmail: admin?.email ?? null,
      assignedAdminPhone: admin?.phone ?? null,
      assignedAt: admin ? (/* @__PURE__ */ new Date()).toISOString() : null
    });
    if (admin) {
      const { id, state, district, name, zone } = saved;
      await tx.user.update({
        where: { id: admin.id },
        data: { metadata: { ...metadataObject(admin.metadata), assignedRegion: { id, state, district, name, zone } } }
      });
      await tx.gosala.updateMany({
        where: { adminId: null, adminEmail: null, region: { equals: name, mode: "insensitive" } },
        data: { adminId: admin.id, adminEmail: admin.email, adminName: admin.name }
      });
    }
    return saved;
  };
  return transaction ? apply(transaction) : runLedgerTx(apply);
}
async function getAllOperationalAdmins() {
  const [users, allGosalas, allBookings, allRegions, payoutAccounts] = await Promise.all([
    prisma.user.findMany({
      where: { role: "OPERATIONS_ADMIN" },
      include: {
        managerAssignments: {
          include: { gosala: true }
        }
      },
      orderBy: { createdAt: "desc" }
    }),
    prisma.gosala.findMany({ where: { isActive: true } }).catch(() => []),
    prisma.booking.findMany({
      select: {
        id: true,
        status: true,
        gosalaId: true,
        gosalaName: true,
        bookingDate: true
      }
    }).catch(() => []),
    getAllOperationalRegions(),
    prisma.payoutAccount.findMany({
      where: { isActive: true, usableFrom: { lte: /* @__PURE__ */ new Date() } },
      select: { userId: true, holderName: true, accountLast4: true },
      orderBy: { createdAt: "desc" }
    })
  ]);
  return users.map((u) => {
    const meta = metadataObject(u.metadata);
    const userEmail = (u.email || "").toLowerCase().trim();
    const assignedGosalaList = allGosalas.filter((g) => {
      const gMeta = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
      const govEmail = (g.adminEmail || gMeta.governingAdminEmail || gMeta.adminEmail || "").toLowerCase().trim();
      return g.adminId && g.adminId === u.id || userEmail && govEmail === userEmail;
    });
    const assignedGosalaNames = assignedGosalaList.map((g) => g.name);
    const assignedGosalaIds = new Set(assignedGosalaList.map((g) => g.id));
    const activeBookings = allBookings.filter(
      (b) => assignedGosalaIds.has(b.gosalaId) || assignedGosalaNames.includes(b.gosalaName)
    );
    const managerCount = u.managerAssignments?.length || assignedGosalaList.length;
    let assignedRegion = allRegions.find((r) => r.assignedAdminId === u.id);
    if (!assignedRegion && meta.assignedRegion) {
      assignedRegion = allRegions.find((r) => r.id === meta.assignedRegion?.id);
    }
    const payout = payoutAccounts.find((account) => account.userId === u.id);
    const bankDetails = payout ? {
      accountHolder: payout.holderName,
      bankName: "Wallet payout account",
      accountNumber: payout.accountLast4 ? `****${payout.accountLast4}` : "",
      ifscCode: "",
      isVerified: true
    } : void 0;
    return {
      id: u.id,
      uniqueId: u.uniqueId || `GMA-OPS-${u.id.slice(0, 4).toUpperCase()}`,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: "admin",
      dbRole: "OPERATIONS_ADMIN",
      isActive: u.isActive,
      assignedRegion: assignedRegion || null,
      assignedRegionId: assignedRegion?.id || null,
      assignedRegionName: assignedRegion?.name || null,
      bankDetails,
      assignedGosalaNames,
      assignedGosalaCount: assignedGosalaList.length,
      assignedManagerCount: managerCount,
      activeBookingsCount: activeBookings.length,
      department: meta.adminData?.department || "Regional Gaushala Operations Hub",
      designation: meta.adminData?.designation || "Regional Operations Officer",
      createdAt: u.createdAt.toISOString(),
      isFree: !assignedRegion && assignedGosalaList.length === 0
    };
  });
}
async function toggleOperationalAdminStatus(adminId, isActive) {
  const admin = await prisma.user.findUnique({ where: { id: adminId } });
  if (!admin) {
    throw new Error(`Operational Admin ${adminId} not found`);
  }
  const updated = await prisma.user.update({
    where: { id: adminId },
    data: { isActive }
  });
  return { ok: true, adminId: updated.id, isActive: updated.isActive };
}
async function createOperationalAdmin(payload, operator) {
  const session = await adminCreateUser(
    {
      name: payload.name,
      email: payload.email,
      phone: payload.phone,
      role: "admin",
      password: payload.password
    },
    operator
  );
  const userId = session.user.id;
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  await prisma.user.update({
    where: { id: userId },
    data: { metadata: {
      ...metadataObject(user.metadata),
      adminData: {
        adminId: session.user.uniqueId,
        designation: payload.designation || "Regional Operations Officer",
        department: payload.department || "Regional Gaushala Operations Hub",
        authorityLevel: "OPERATIONS_ADMIN"
      }
    } }
  });
  let assignedRegion = null;
  if (payload.assignedRegionId) {
    assignedRegion = await assignRegionAdmin(payload.assignedRegionId, userId);
  }
  return {
    id: userId,
    uniqueId: session.user.uniqueId,
    name: session.user.name,
    email: session.user.email,
    phone: session.user.phone,
    role: "admin",
    dbRole: "OPERATIONS_ADMIN",
    isActive: true,
    assignedRegion,
    assignedRegionId: assignedRegion?.id || null,
    assignedRegionName: assignedRegion?.name || null,
    assignedGosalaNames: [],
    assignedGosalaCount: 0,
    assignedManagerCount: 0,
    activeBookingsCount: 0,
    department: payload.department || "Regional Gaushala Operations Hub",
    designation: payload.designation || "Regional Operations Officer",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    isFree: !assignedRegion
  };
}
async function executeDataMigration(payload, operator) {
  const { sourceAdminId, targetAdminId } = payload;
  if (!sourceAdminId || !targetAdminId || sourceAdminId === targetAdminId) {
    throw new Error("Choose two different Operations Admins");
  }
  return runLedgerTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id IN (${sourceAdminId}, ${targetAdminId}) ORDER BY id FOR UPDATE`;
    const [source, target] = await Promise.all([
      tx.user.findUnique({ where: { id: sourceAdminId } }),
      tx.user.findUnique({ where: { id: targetAdminId } })
    ]);
    if (source?.role !== "OPERATIONS_ADMIN" || target?.role !== "OPERATIONS_ADMIN" || !target.isActive) {
      throw new Error("Choose a valid source and an active Operations Admin as the target");
    }
    const sourceRegion = (await getAllOperationalRegions(tx)).find((row) => row.assignedAdminId === source.id);
    const transferRegion = payload.transferRegion !== false && Boolean(sourceRegion);
    const gosalas = await tx.gosala.findMany({
      where: { OR: [{ adminId: source.id }, { adminId: null, adminEmail: { equals: source.email, mode: "insensitive" } }] }
    });
    if (!gosalas.length && !transferRegion) throw new Error("The source admin has no portfolio to transfer");
    for (const gosala of gosalas) {
      const meta = metadataObject(gosala.metadata);
      const acting = meta.isActingManager && (!meta.managerId || meta.managerId === source.id);
      await tx.gosala.update({
        where: { id: gosala.id, updatedAt: gosala.updatedAt },
        data: {
          adminId: target.id,
          adminEmail: target.email,
          adminName: target.name,
          metadata: {
            ...meta,
            adminId: target.id,
            adminName: target.name,
            adminEmail: target.email,
            governingAdminName: target.name,
            governingAdminEmail: target.email,
            governingAdminRole: "admin",
            ...acting ? { managerId: target.id, managerName: `${target.name} (Acting Manager)` } : {}
          }
        }
      });
    }
    const gosalaIds = gosalas.map((row) => row.id);
    const [transferredManagersCount, transferredBookingsCount, payout] = await Promise.all([
      tx.gosalaManagerAssignment.count({ where: { gosalaId: { in: gosalaIds } } }),
      tx.booking.count({ where: { gosalaId: { in: gosalaIds } } }),
      tx.payoutAccount.findFirst({ where: { userId: target.id, isActive: true, usableFrom: { lte: /* @__PURE__ */ new Date() } } })
    ]);
    if (transferRegion && sourceRegion) await assignRegionAdmin(sourceRegion.id, target.id, tx);
    const sourceDeactivated = payload.deactivateSource !== false;
    if (sourceDeactivated) await tx.user.update({ where: { id: source.id }, data: { isActive: false } });
    const certificate = {
      id: `MIG-${crypto6.randomUUID()}`,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      sourceAdminId: source.id,
      sourceAdminName: source.name,
      sourceAdminEmail: source.email,
      targetAdminId: target.id,
      targetAdminName: target.name,
      targetAdminEmail: target.email,
      ...transferRegion && sourceRegion ? { regionId: sourceRegion.id } : {},
      regionName: transferRegion && sourceRegion ? sourceRegion.name : "Gaushala portfolio",
      transferredGosalas: gosalas.map((row) => row.name),
      transferredManagersCount,
      transferredBookingsCount,
      sourceDeactivated,
      bankingHandoverStatus: payout ? "COMPLETED" : "PENDING_VERIFICATION",
      targetBankDetailsSummary: payout?.accountLast4 ? `Account ending in ${payout.accountLast4}` : payout ? "Wallet payout account" : "Wallet payout account pending",
      operatorRole: operator?.role || "super_admin",
      operatorName: operator?.name || "Super Admin",
      notes: payload.notes
    };
    await tx.operationalMigrationRecord.create({ data: { id: certificate.id, data: JSON.parse(JSON.stringify(certificate)) } });
    return { ok: true, certificate };
  });
}
async function getMigrationHistory() {
  const rows = await prisma.operationalMigrationRecord.findMany({ orderBy: { createdAt: "desc" } });
  const ids = new Set(rows.map((row) => row.id));
  const legacy = readLegacyFile(MIGRATION_HISTORY_FILE).filter((row) => !ids.has(row.id));
  return [...rows.map((row) => row.data), ...legacy];
}

// server/services/googlePlacesService.ts
function extractCoordsFromGoogleUrl(url) {
  if (!url) return null;
  const atMatch = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (atMatch) {
    const lat = parseFloat(atMatch[1]);
    const lng = parseFloat(atMatch[2]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  const protoMatch = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (protoMatch) {
    const lat = parseFloat(protoMatch[1]);
    const lng = parseFloat(protoMatch[2]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  const qMatch = url.match(/[?&](?:q|query)=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (qMatch) {
    const lat = parseFloat(qMatch[1]);
    const lng = parseFloat(qMatch[2]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  const llMatch = url.match(/[?&]ll=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (llMatch) {
    const lat = parseFloat(llMatch[1]);
    const lng = parseFloat(llMatch[2]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  return null;
}
function extractPlaceNameFromGoogleUrl(url) {
  if (!url) return null;
  const placeMatch = url.match(/\/place\/([^/@?]+)/);
  if (placeMatch && placeMatch[1]) {
    try {
      const decoded = decodeURIComponent(placeMatch[1].replace(/\+/g, " "));
      if (decoded.trim().length > 0) return decoded.trim();
    } catch {
    }
  }
  return null;
}
function parseRawCoordinates(input) {
  if (!input) return null;
  const trimmed = input.trim();
  const decMatch = trimmed.match(/^(-?\d{1,2}(?:\.\d+)?)[,\s]+(-?\d{1,3}(?:\.\d+)?)$/);
  if (decMatch) {
    const lat = parseFloat(decMatch[1]);
    const lng = parseFloat(decMatch[2]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  const dmsRegex = /(\d+)[°\s]+(\d+)['\s]+([\d.]+)?["\s]*([NSEW])/gi;
  const matches = [...trimmed.matchAll(dmsRegex)];
  if (matches.length === 2) {
    const convertDms = (deg, min, sec, dir) => {
      let val = parseFloat(deg) + parseFloat(min) / 60 + (sec ? parseFloat(sec) / 3600 : 0);
      if (dir.toUpperCase() === "S" || dir.toUpperCase() === "W") val = -val;
      return val;
    };
    const lat = convertDms(matches[0][1], matches[0][2], matches[0][3], matches[0][4]);
    const lng = convertDms(matches[1][1], matches[1][2], matches[1][3], matches[1][4]);
    if (isValidLatLong(lat, lng)) return { lat, lng };
  }
  return null;
}
function isValidLatLong(lat, lng) {
  return !isNaN(lat) && !isNaN(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}
async function expandGoogleShortUrl(shortUrl) {
  try {
    const res = await fetch(shortUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(4e3)
    });
    const loc = res.headers.get("location");
    if (loc) {
      if (loc.includes("maps.app.goo.gl") || loc.includes("goo.gl/maps")) {
        return expandGoogleShortUrl(loc);
      }
      return loc;
    }
    return shortUrl;
  } catch (err) {
    return shortUrl;
  }
}
async function resolveGoogleMapsLinkOrCoords(input) {
  const cleanInput = (input || "").trim();
  if (!cleanInput) return null;
  const directCoords = parseRawCoordinates(cleanInput);
  if (directCoords) {
    const nearest = await findNearestOperationalHub(directCoords.lat, directCoords.lng);
    return {
      id: `coord-${directCoords.lat.toFixed(4)}-${directCoords.lng.toFixed(4)}`,
      name: `Gaushala Premise (${directCoords.lat.toFixed(4)}, ${directCoords.lng.toFixed(4)})`,
      address: `Coordinates: ${directCoords.lat.toFixed(5)}, ${directCoords.lng.toFixed(5)} near ${nearest.hub.city}, ${nearest.hub.state}`,
      city: nearest.hub.city,
      state: nearest.hub.state,
      lat: directCoords.lat,
      lng: directCoords.lng,
      source: "coordinates",
      hubId: nearest.hub.id,
      hubName: nearest.hub.name,
      suggestedRegion: `${nearest.hub.name} (${nearest.hub.city}, ${nearest.hub.state})`
    };
  }
  if (cleanInput.includes("google.com/maps") || cleanInput.includes("maps.app.goo.gl") || cleanInput.includes("goo.gl/maps") || cleanInput.startsWith("http")) {
    let targetUrl = cleanInput;
    if (cleanInput.includes("maps.app.goo.gl") || cleanInput.includes("goo.gl/maps")) {
      targetUrl = await expandGoogleShortUrl(cleanInput);
    }
    const coords = extractCoordsFromGoogleUrl(targetUrl);
    const placeName = extractPlaceNameFromGoogleUrl(targetUrl);
    if (coords) {
      const nearest = await findNearestOperationalHub(coords.lat, coords.lng);
      const name = placeName || "Custom Gaushala from Google Maps";
      const address = placeName ? `${placeName}, ${nearest.hub.city}, ${nearest.hub.state}` : `Google Maps Pin: ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)} (${nearest.hub.city}, ${nearest.hub.state})`;
      return {
        id: `gmaps-${coords.lat.toFixed(4)}-${coords.lng.toFixed(4)}`,
        name,
        address,
        city: nearest.hub.city,
        state: nearest.hub.state,
        lat: coords.lat,
        lng: coords.lng,
        source: "google_maps_link",
        hubId: nearest.hub.id,
        hubName: nearest.hub.name,
        suggestedRegion: `${nearest.hub.name} (${nearest.hub.city}, ${nearest.hub.state})`
      };
    }
  }
  return null;
}
async function searchGooglePlacesApi(query, apiKey) {
  const key = apiKey || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_PLACES_API_KEY;
  if (!key) {
    return [];
  }
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];
  try {
    const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(
      cleanQuery
    )}&region=in&key=${key}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4e3) });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data.results)) return [];
    const hubs = await getAllOperationalHubs();
    const places = data.results.filter((place) => Number.isFinite(place.geometry?.location?.lat) && Number.isFinite(place.geometry?.location?.lng));
    return await Promise.all(places.slice(0, 5).map(async (p) => {
      const { lat, lng } = p.geometry.location;
      const nearest = await findNearestOperationalHub(lat, lng, hubs);
      return {
        id: `gplaces-${p.place_id}`,
        name: p.name,
        address: p.formatted_address || `${p.name}, India`,
        city: nearest.hub.city,
        state: nearest.hub.state,
        lat,
        lng,
        source: "google_places_api",
        hubId: nearest.hub.id,
        hubName: nearest.hub.name,
        suggestedRegion: `${nearest.hub.name} (${nearest.hub.city}, ${nearest.hub.state})`
      };
    }));
  } catch (err) {
    console.warn("Google Places API search failed:", err);
    return [];
  }
}

// server/walletRoutes.ts
import crypto9 from "node:crypto";

// server/services/settlementService.ts
var BP_TOTAL = 1e4;
var DEFAULT_PLATFORM_BP = 1e3;
var DEFAULT_MANAGER_BP = 3e3;
var DEFAULT_DELAY_DAYS = 2;
var DAY_MS = 24 * 60 * 60 * 1e3;
function computeShares(grossPaise, taxPaise, platformBp, managerBp) {
  if (grossPaise < 0n || taxPaise < 0n || taxPaise > grossPaise) {
    throw new LedgerError("Tax cannot exceed the amount paid", "INVALID");
  }
  const adminBp = BP_TOTAL - platformBp - managerBp;
  if (!Number.isInteger(platformBp) || !Number.isInteger(managerBp) || platformBp < 0 || managerBp < 0 || adminBp < 0) {
    throw new LedgerError("Platform and manager percentages cannot add up to more than 100%", "INVALID");
  }
  const net = grossPaise - taxPaise;
  const managerPaise = net * BigInt(managerBp) / BigInt(BP_TOTAL);
  const adminPaise = net * BigInt(adminBp) / BigInt(BP_TOTAL);
  const platformPaise = net - managerPaise - adminPaise;
  return { grossPaise, taxPaise, platformPaise, adminPaise, managerPaise, platformBp, adminBp, managerBp };
}
function splitEqually(totalPaise, recipients) {
  const out = /* @__PURE__ */ new Map();
  if (!recipients.length) return out;
  const n = BigInt(recipients.length);
  const base = totalPaise / n;
  let extra = totalPaise - base * n;
  for (const id of recipients) {
    const add = extra > 0n ? 1n : 0n;
    if (extra > 0n) extra -= 1n;
    out.set(id, base + add);
  }
  return out;
}
function envDelayDays() {
  const raw = (process.env.GOMAA_SETTLEMENT_DELAY_DAYS || "").trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : null;
}
async function getWalletConfig(db = prisma) {
  const row = await db.walletConfig.findUnique({ where: { id: 1 } });
  return {
    platformBp: row?.platformBp ?? DEFAULT_PLATFORM_BP,
    // GOMAA_SETTLEMENT_DELAY_DAYS lets a test environment release earnings straight away (0).
    // Leave it unset in production: the wallet setting (2 days by default) is used.
    settlementDelayDays: envDelayDays() ?? row?.settlementDelayDays ?? DEFAULT_DELAY_DAYS
  };
}
async function getManagerBpFor(gosalaId, db = prisma) {
  const own = await db.splitPolicy.findFirst({
    where: { OR: [{ policyKey: gosalaId }, { gosalaId }] }
  });
  if (own) return { managerBp: own.managerBp, policyKey: own.policyKey, isDefault: false };
  const def = await db.splitPolicy.findUnique({ where: { policyKey: "DEFAULT" } });
  return { managerBp: def?.managerBp ?? DEFAULT_MANAGER_BP, policyKey: "DEFAULT", isDefault: true };
}
function isFixedCommission(type) {
  return type?.toLowerCase() === "fixed_per_booking" || type?.toLowerCase() === "fixed";
}
function getPlatformBpFor(gosala, defaultPlatformBp) {
  if (isFixedCommission(gosala?.commissionType)) return 0;
  const value = gosala?.commissionValue;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value * 100) : defaultPlatformBp;
}
async function recordBookingPayment(booking, transaction) {
  const record = async (tx) => {
    const existing = await tx.bookingSettlement.findUnique({ where: { bookingId: booking.id } });
    if (existing) return { created: false, settlementId: existing.id };
    const cfg = await getWalletConfig(tx);
    const policy = await getManagerBpFor(booking.gosalaId, tx);
    const grossPaise = BigInt(Math.round(booking.totalAmount * 100));
    const taxPaise = BigInt(Math.round(booking.taxFee * 100));
    const net = grossPaise - taxPaise;
    if (grossPaise < 0n || taxPaise < 0n || net < 0n) {
      throw new LedgerError("Tax cannot exceed the amount paid", "INVALID");
    }
    const gosala = booking.commissionRupees === void 0 ? await tx.gosala.findUnique({
      where: { id: booking.gosalaId },
      select: { commissionType: true, commissionValue: true }
    }) : null;
    const commissionRupees = booking.commissionRupees ?? (isFixedCommission(gosala?.commissionType) ? gosala?.commissionValue ?? 400 : void 0);
    let shares;
    if (commissionRupees === void 0) {
      const platformBp = getPlatformBpFor(gosala, cfg.platformBp);
      const managerBp = Math.min(policy.managerBp, BP_TOTAL - platformBp);
      shares = computeShares(grossPaise, taxPaise, platformBp, managerBp);
    } else {
      const commissionPaise = BigInt(Math.round(commissionRupees * 100));
      const platformPaise = commissionPaise < 0n ? 0n : commissionPaise > net ? net : commissionPaise;
      const platformBp = net === 0n ? 0 : Number((platformPaise * BigInt(BP_TOTAL) + net / 2n) / net);
      const managerBp = Math.min(policy.managerBp, BP_TOTAL - platformBp);
      const requestedManagerPaise = net * BigInt(policy.managerBp) / BigInt(BP_TOTAL);
      const remainingPaise = net - platformPaise;
      const managerPaise = requestedManagerPaise > remainingPaise ? remainingPaise : requestedManagerPaise;
      shares = {
        grossPaise,
        taxPaise,
        platformPaise,
        managerPaise,
        platformBp,
        managerBp,
        adminPaise: net - platformPaise - managerPaise,
        adminBp: BP_TOTAL - platformBp - managerBp
      };
    }
    const paidAt = booking.paymentCapturedAt ?? booking.createdAt ?? /* @__PURE__ */ new Date();
    const source = booking.paymentProvider === "WALLET" ? "WALLET" : "RAZORPAY";
    if (grossPaise > 0n) {
      const escrow = await getSystemWallet(tx, "ESCROW");
      await postEntry(tx, {
        walletId: escrow.id,
        type: "CREDIT",
        amountPaise: grossPaise,
        purpose: "ESCROW_IN",
        idempotencyKey: `escrow_in:${booking.id}`,
        bookingId: booking.id,
        referenceId: booking.id,
        description: `Customer payment held in escrow for ${booking.id}`,
        metadata: { source }
      });
    }
    const row = await tx.bookingSettlement.create({
      data: {
        bookingId: booking.id,
        gosalaId: booking.gosalaId,
        gosalaName: booking.gosalaName,
        customerId: booking.customerId,
        grossPaise: shares.grossPaise,
        taxPaise: shares.taxPaise,
        platformPaise: shares.platformPaise,
        adminPaise: shares.adminPaise,
        managerPaise: shares.managerPaise,
        platformBp: shares.platformBp,
        managerBp: shares.managerBp,
        adminBp: shares.adminBp,
        paymentSource: source,
        status: "HELD",
        paidAt,
        eligibleAt: new Date(paidAt.getTime() + cfg.settlementDelayDays * DAY_MS)
      }
    });
    return { created: true, settlementId: row.id };
  };
  return transaction ? record(transaction) : runLedgerTx(record);
}
async function backfillSettlements() {
  const have = await prisma.bookingSettlement.findMany({ select: { bookingId: true } });
  const skip = new Set(have.map((h) => h.bookingId));
  const bookings = await prisma.booking.findMany({
    where: {
      isPaid: true,
      paymentStatus: "CAPTURED",
      status: { notIn: ["REJECTED", "CANCELLED"] }
    }
  });
  let created = 0;
  for (const b of bookings) {
    if (skip.has(b.id)) continue;
    const res = await recordBookingPayment({
      id: b.id,
      gosalaId: b.gosalaId,
      gosalaName: b.gosalaName,
      customerId: b.customerId,
      totalAmount: b.totalAmount,
      taxFee: b.taxFee,
      commissionRupees: b.commissionSnapshot || b.commissionAmount || (b.commissionPct === 0 ? 0 : void 0),
      paymentProvider: b.paymentProvider,
      paymentCapturedAt: b.paymentCapturedAt,
      createdAt: b.createdAt
    });
    if (res.created) created++;
  }
  return { scanned: bookings.length, created };
}
async function runMaturity(now = /* @__PURE__ */ new Date()) {
  const due = await prisma.bookingSettlement.findMany({
    where: { status: "HELD", eligibleAt: { lte: now } },
    select: { id: true, bookingId: true, grossPaise: true }
  });
  if (!due.length) return { moved: 0 };
  const bookings = await prisma.booking.findMany({
    where: { id: { in: due.map((d) => d.bookingId) } },
    select: { id: true, status: true }
  });
  const blocked = new Set(bookings.filter((b) => b.status === "REJECTED" || b.status === "CANCELLED").map((b) => b.id));
  const ids = due.filter((d) => !blocked.has(d.bookingId)).map((d) => d.id);
  if (!ids.length) return { moved: 0 };
  const res = await prisma.bookingSettlement.updateMany({
    where: { id: { in: ids }, status: "HELD" },
    data: { status: "READY_FOR_APPROVAL", readyAt: now }
  });
  if (res.count > 0) {
    const total = due.filter((d) => ids.includes(d.id)).reduce((sum, d) => sum + BigInt(d.grossPaise), 0n);
    void notifySuperAdmins(messages.readyForApproval(res.count, total));
  }
  return { moved: res.count };
}
async function recipientsFor(tx, gosalaId) {
  let gosala = await tx.gosala.findUnique({ where: { id: gosalaId } });
  if (!gosala) {
    gosala = await tx.gosala.findFirst({
      where: { OR: [{ id: gosalaId }, { name: { equals: gosalaId, mode: "insensitive" } }] }
    });
  }
  if (!gosala) throw new LedgerError("Gaushala for this booking no longer exists", "INVALID");
  const metadata = gosala.metadata && typeof gosala.metadata === "object" ? gosala.metadata : {};
  const adminId = gosala.adminId || metadata.adminId;
  const adminEmail = gosala.adminEmail || metadata.governingAdminEmail;
  const admin = await tx.user.findFirst({
    where: {
      isActive: true,
      role: { in: ["OPERATIONS_ADMIN", "SUPER_ADMIN"] },
      OR: adminId ? [{ id: adminId }, { uniqueId: adminId }] : adminEmail ? [{ email: { equals: adminEmail, mode: "insensitive" } }] : []
    },
    select: { id: true }
  });
  const assignments = await tx.gosalaManagerAssignment.findMany({
    where: { gosalaId: gosala.id, status: "Active", user: { isActive: true, role: "GOSALA_MANAGER" } },
    orderBy: [{ assignedAt: "asc" }, { userId: "asc" }],
    select: { userId: true }
  });
  const managers = assignments.map((assignment) => assignment.userId);
  if (!managers.length && metadata.isActingManager && admin && (!metadata.managerId || metadata.managerId === admin.id)) {
    managers.push(admin.id);
  }
  return { gosala, admins: admin ? [admin.id] : [], managers };
}
async function approveSettlement(settlementId, actor, note) {
  await ensureSystemWallets();
  return runLedgerTx(async (tx) => {
    const s = await tx.bookingSettlement.findUnique({ where: { id: settlementId } });
    if (!s) throw new LedgerError("Settlement not found", "INVALID");
    if (s.status === "RELEASED") return { id: s.id, replay: true, releaseGroupId: s.releaseGroupId };
    if (s.status !== "READY_FOR_APPROVAL" && s.status !== "HELD") {
      throw new LedgerError(
        `Settlement is ${s.status.toLowerCase().replace(/_/g, " ")} and cannot be approved`,
        "CONFLICT"
      );
    }
    if (s.status === "HELD" && s.eligibleAt > /* @__PURE__ */ new Date()) {
      throw new LedgerError(`Not ready yet. Eligible from ${s.eligibleAt.toISOString()}`, "CONFLICT");
    }
    const booking = await tx.booking.findUnique({ where: { id: s.bookingId }, select: { status: true } });
    if (booking && (booking.status === "REJECTED" || booking.status === "CANCELLED")) {
      throw new LedgerError(`Booking was ${booking.status.toLowerCase()}. Refund it instead of releasing it.`, "CONFLICT");
    }
    const { gosala, admins, managers } = await recipientsFor(tx, s.gosalaId);
    if (s.adminPaise > 0n && !admins.length) {
      throw new LedgerError("Gaushala has no Operations Admin assigned to receive earnings", "CONFLICT");
    }
    if (s.managerPaise > 0n && !managers.length) {
      throw new LedgerError("Gaushala has no active manager assigned to receive earnings", "CONFLICT");
    }
    const claimed = await tx.bookingSettlement.updateMany({
      where: { id: s.id, status: { in: ["READY_FOR_APPROVAL", "HELD"] } },
      data: { status: "RELEASED" }
    });
    if (claimed.count !== 1) throw new LedgerError("Settlement was already handled by someone else", "CONFLICT");
    const groupId = `rel_${s.id}`;
    const escrow = await getSystemWallet(tx, "ESCROW");
    const platform = await getSystemWallet(tx, "PLATFORM");
    const tax = await getSystemWallet(tx, "TAX");
    const base = { groupId, bookingId: s.bookingId, referenceId: s.bookingId };
    const entries = s.grossPaise > 0n ? [
      {
        ...base,
        walletId: escrow.id,
        type: "DEBIT",
        amountPaise: s.grossPaise,
        purpose: "ESCROW_OUT",
        idempotencyKey: `${groupId}:escrow`,
        description: `Released from escrow for ${s.bookingId}`
      }
    ] : [];
    if (s.taxPaise > 0n) {
      entries.push({ ...base, walletId: tax.id, type: "CREDIT", amountPaise: s.taxPaise, purpose: "TAX_COLLECTED", idempotencyKey: `${groupId}:tax`, description: `Tax collected on ${s.bookingId}` });
    }
    if (s.platformPaise > 0n) {
      entries.push({ ...base, walletId: platform.id, type: "CREDIT", amountPaise: s.platformPaise, purpose: "PLATFORM_FEE", idempotencyKey: `${groupId}:platform`, description: `Platform commission on ${s.bookingId}` });
    }
    for (const [uid, amt] of splitEqually(s.adminPaise, admins)) {
      if (amt <= 0n) continue;
      const w = await getUserWallet(tx, uid);
      entries.push({ ...base, walletId: w.id, type: "CREDIT", amountPaise: amt, purpose: "SETTLEMENT_RELEASE", idempotencyKey: `${groupId}:admin:${uid}`, description: `Admin share (${s.adminBp / 100}%) for ${s.bookingId}`, metadata: { role: "ADMIN", gosala: gosala.name } });
    }
    for (const [uid, amt] of splitEqually(s.managerPaise, managers)) {
      if (amt <= 0n) continue;
      const w = await getUserWallet(tx, uid);
      entries.push({ ...base, walletId: w.id, type: "CREDIT", amountPaise: amt, purpose: "SETTLEMENT_RELEASE", idempotencyKey: `${groupId}:manager:${uid}`, description: `Manager share (${s.managerBp / 100}%) for ${s.bookingId}`, metadata: { role: "MANAGER", gosala: gosala.name } });
    }
    await postGroup(tx, entries, { balanced: true });
    await tx.bookingSettlement.update({
      where: { id: s.id },
      data: {
        releaseGroupId: groupId,
        decidedById: actor.userId,
        decidedByName: actor.name,
        decidedAt: /* @__PURE__ */ new Date(),
        decisionNote: note ?? null
      }
    });
    return { id: s.id, replay: false, releaseGroupId: groupId };
  });
}
async function rejectSettlement(settlementId, actor, note) {
  if (!note || !note.trim()) throw new LedgerError("A reason is required to reject a settlement", "INVALID");
  const res = await prisma.bookingSettlement.updateMany({
    where: { id: settlementId, status: { in: ["HELD", "READY_FOR_APPROVAL"] } },
    data: { status: "REJECTED", decidedById: actor.userId, decidedByName: actor.name, decidedAt: /* @__PURE__ */ new Date(), decisionNote: note.trim() }
  });
  if (res.count !== 1) throw new LedgerError("Only held or ready settlements can be rejected", "CONFLICT");
  return { id: settlementId };
}
async function refundSettlement(settlementId, actor, note) {
  if (!note || !note.trim()) throw new LedgerError("A reason is required to refund a booking", "INVALID");
  await ensureSystemWallets();
  return runLedgerTx(async (tx) => {
    const s = await tx.bookingSettlement.findUnique({ where: { id: settlementId } });
    if (!s) throw new LedgerError("Settlement not found", "INVALID");
    if (s.status === "REFUNDED") return { id: s.id, replay: true };
    if (s.status === "RELEASED") {
      throw new LedgerError("This money was already released to wallets. It cannot be refunded from escrow.", "CONFLICT");
    }
    const claimed = await tx.bookingSettlement.updateMany({
      where: { id: s.id, status: { in: ["HELD", "READY_FOR_APPROVAL", "REJECTED"] } },
      data: { status: "REFUNDED", decidedById: actor.userId, decidedByName: actor.name, decidedAt: /* @__PURE__ */ new Date(), decisionNote: note.trim() }
    });
    if (claimed.count !== 1) throw new LedgerError("Settlement was already handled by someone else", "CONFLICT");
    const groupId = `ref_${s.id}`;
    const escrow = await getSystemWallet(tx, "ESCROW");
    const customer = await getUserWallet(tx, s.customerId);
    await postGroup(
      tx,
      [
        { walletId: escrow.id, type: "DEBIT", amountPaise: s.grossPaise, purpose: "ESCROW_OUT", idempotencyKey: `${groupId}:escrow`, groupId, bookingId: s.bookingId, referenceId: s.bookingId, description: `Refund of ${s.bookingId} from escrow` },
        { walletId: customer.id, type: "CREDIT", amountPaise: s.grossPaise, purpose: "BOOKING_REFUND", idempotencyKey: `${groupId}:customer`, groupId, bookingId: s.bookingId, referenceId: s.bookingId, description: `Refund for booking ${s.bookingId}` }
      ],
      { balanced: true }
    );
    return { id: s.id, replay: false };
  });
}
async function validateManagerBp(managerBp, gosala = null, db = prisma) {
  if (!Number.isInteger(managerBp) || managerBp < 0 || managerBp > BP_TOTAL) {
    throw new LedgerError("Manager percentage must be between 0% and 100%", "INVALID");
  }
  const cfg = await getWalletConfig(db);
  const platformBp = getPlatformBpFor(gosala, cfg.platformBp);
  if (platformBp + managerBp > BP_TOTAL) {
    throw new LedgerError(
      `Manager can be at most ${(BP_TOTAL - platformBp) / 100}% because the platform commission is ${platformBp / 100}%`,
      "INVALID"
    );
  }
}
async function requestSplitChange(args) {
  const gosala = await prisma.gosala.findUnique({ where: { id: args.gosalaId } });
  if (!gosala) throw new LedgerError("Gaushala not found", "INVALID");
  await validateManagerBp(args.managerBp, gosala);
  const pending2 = await prisma.splitPolicyRequest.findFirst({ where: { policyKey: gosala.id, status: "PENDING" } });
  if (pending2) throw new LedgerError("A change for this gaushala is already waiting for Super Admin approval", "CONFLICT");
  const current = await getManagerBpFor(gosala.id);
  if (current.managerBp === args.managerBp) throw new LedgerError("That is already the current manager percentage", "CONFLICT");
  return prisma.splitPolicyRequest.create({
    data: {
      policyKey: gosala.id,
      gosalaId: gosala.id,
      gosalaName: gosala.name,
      currentManagerBp: current.managerBp,
      proposedManagerBp: args.managerBp,
      requestedById: args.actor.userId,
      requestedByName: args.actor.name,
      reason: args.reason?.trim() || null
    }
  });
}
async function decideSplitChange(requestId, actor, approve, note) {
  const req = await prisma.splitPolicyRequest.findUnique({ where: { id: requestId } });
  if (!req) throw new LedgerError("Request not found", "INVALID");
  if (req.status !== "PENDING") throw new LedgerError("This request was already decided", "CONFLICT");
  return prisma.$transaction(async (tx) => {
    if (approve) {
      const gosala = await tx.gosala.findUnique({ where: { id: req.policyKey } });
      if (!gosala) throw new LedgerError("Gaushala not found", "INVALID");
      await validateManagerBp(req.proposedManagerBp, gosala, tx);
    }
    const claimed = await tx.splitPolicyRequest.updateMany({
      where: { id: requestId, status: "PENDING" },
      data: { status: approve ? "APPROVED" : "REJECTED", decidedById: actor.userId, decidedByName: actor.name, decisionNote: note ?? null, decidedAt: /* @__PURE__ */ new Date() }
    });
    if (claimed.count !== 1) throw new LedgerError("This request was already decided", "CONFLICT");
    if (approve) {
      await tx.splitPolicy.upsert({
        where: { policyKey: req.policyKey },
        update: { managerBp: req.proposedManagerBp, approvedById: actor.userId },
        create: { policyKey: req.policyKey, gosalaId: req.gosalaId, managerBp: req.proposedManagerBp, approvedById: actor.userId }
      });
    }
    return { id: requestId, approved: approve };
  });
}
async function setSplitPolicyDirect(args) {
  const isDefault = args.policyKey === "DEFAULT";
  const gosala = isDefault ? null : await prisma.gosala.findUnique({ where: { id: args.policyKey } });
  if (!isDefault && !gosala) throw new LedgerError("Gaushala not found", "INVALID");
  await validateManagerBp(args.managerBp, gosala);
  return prisma.splitPolicy.upsert({
    where: { policyKey: args.policyKey },
    update: { managerBp: args.managerBp, approvedById: args.actor.userId },
    create: { policyKey: args.policyKey, gosalaId: isDefault ? null : args.policyKey, managerBp: args.managerBp, approvedById: args.actor.userId }
  });
}
async function setPlatformBp(platformBp, actor, db = prisma) {
  if (!Number.isInteger(platformBp) || platformBp < 0 || platformBp > BP_TOTAL) {
    throw new LedgerError("Platform percentage must be between 0% and 100%", "INVALID");
  }
  const policies = await db.splitPolicy.findMany();
  const overrides = await db.gosala.findMany({
    where: { id: { in: policies.map((p) => p.gosalaId ?? p.policyKey) }, OR: [
      { commissionValue: { not: null } },
      { commissionType: { in: ["fixed", "FIXED_PER_BOOKING"] } }
    ] },
    select: { id: true }
  });
  const overrideIds = new Set(overrides.map((g) => g.id));
  const worst = Math.max(0, ...policies.filter((p) => !overrideIds.has(p.gosalaId ?? p.policyKey)).map((p) => p.managerBp));
  const defaultBp = policies.find((p) => p.policyKey === "DEFAULT")?.managerBp ?? DEFAULT_MANAGER_BP;
  const highest = Math.max(worst, defaultBp);
  if (platformBp + highest > BP_TOTAL) {
    throw new LedgerError(
      `With ${platformBp / 100}% platform commission, a manager share of ${highest / 100}% would leave the admin with a negative share. Lower the manager percentage first.`,
      "CONFLICT"
    );
  }
  return db.walletConfig.upsert({
    where: { id: 1 },
    update: { platformBp, updatedById: actor.userId },
    create: { id: 1, platformBp, updatedById: actor.userId }
  });
}
async function getReleaseCredits(settlementId) {
  const s = await prisma.bookingSettlement.findUnique({ where: { id: settlementId } });
  if (!s) return null;
  const rows = await prisma.walletTransaction.findMany({
    where: { groupId: `rel_${settlementId}`, purpose: "SETTLEMENT_RELEASE", type: "CREDIT" },
    include: { wallet: { select: { userId: true } } }
  });
  return {
    bookingId: s.bookingId,
    gosalaName: s.gosalaName,
    credits: rows.filter((r) => r.wallet.userId).map((r) => ({ userId: r.wallet.userId, amountPaise: BigInt(r.amountPaise) }))
  };
}

// server/services/withdrawalService.ts
import crypto8 from "node:crypto";

// server/services/payoutProvider.ts
import crypto7 from "node:crypto";
var SandboxProvider = class {
  mode = "SANDBOX";
  async send(req) {
    const id = `sbx_${req.requestId.replace(/-/g, "").slice(0, 14)}`;
    return { state: "PAID", providerPayoutId: id, utr: `SANDBOX-${crypto7.randomBytes(5).toString("hex").toUpperCase()}` };
  }
  async status(providerPayoutId) {
    return { state: "PAID", providerPayoutId, utr: `SANDBOX-${providerPayoutId.slice(-8).toUpperCase()}` };
  }
};
var API2 = "https://api.razorpay.com/v1";
var RazorpayXProvider = class {
  mode = "RAZORPAYX";
  keyId;
  keySecret;
  accountNumber;
  fetchImpl;
  constructor(keyId, keySecret, accountNumber, fetchImpl = fetch) {
    this.keyId = keyId;
    this.keySecret = keySecret;
    this.accountNumber = accountNumber;
    this.fetchImpl = fetchImpl;
  }
  async call(path3, method, body, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15e3);
    try {
      const res = await this.fetchImpl(`${API2}${path3}`, {
        method,
        signal: controller.signal,
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64")}`,
          ...body ? { "Content-Type": "application/json" } : {},
          ...extraHeaders
        },
        ...body ? { body: JSON.stringify(body) } : {}
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const reason = json?.error?.description || `Provider returned ${res.status}`;
        const err = new Error(reason);
        err.status = res.status;
        throw err;
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }
  mapStatus(p) {
    const st = String(p?.status || "");
    if (st === "processed") return { state: "PAID", providerPayoutId: p.id, utr: String(p.utr || "") };
    if (st === "failed" || st === "rejected" || st === "cancelled" || st === "reversed") {
      return { state: "FAILED", reason: p?.failure_reason || p?.status_details?.description || `Payout ${st}` };
    }
    return { state: "PROCESSING", providerPayoutId: p.id };
  }
  async send(req) {
    try {
      let contactId = req.existingContactId || void 0;
      if (!contactId) {
        const c = await this.call("/contacts", "POST", {
          name: req.contactName,
          email: req.contactEmail,
          contact: req.contactPhone,
          type: "employee",
          // RazorpayX allows at most 40 characters here
          reference_id: `gc_${req.requestId.replace(/-/g, "")}`
        });
        contactId = c.id;
      }
      let fundAccountId = req.existingFundAccountId || void 0;
      if (!fundAccountId) {
        const body = req.target.type === "BANK" ? {
          contact_id: contactId,
          account_type: "bank_account",
          bank_account: { name: req.target.holderName, ifsc: req.target.ifsc, account_number: req.target.accountNumber }
        } : { contact_id: contactId, account_type: "vpa", vpa: { address: req.target.vpa } };
        const f = await this.call("/fund_accounts", "POST", body);
        fundAccountId = f.id;
      }
      const amountRupees = Number(req.amountPaise) / 100;
      const mode = req.target.type === "UPI" ? "UPI" : amountRupees > 5e5 ? "NEFT" : "IMPS";
      const p = await this.call(
        "/payouts",
        "POST",
        {
          account_number: this.accountNumber,
          fund_account_id: fundAccountId,
          amount: Number(req.amountPaise),
          currency: "INR",
          mode,
          purpose: "payout",
          queue_if_low_balance: false,
          reference_id: req.requestId,
          narration: "GOMAA wallet withdrawal"
        },
        { "X-Payout-Idempotency": req.requestId }
      );
      const out = this.mapStatus(p);
      return out.state === "FAILED" ? out : { ...out, contactId, fundAccountId };
    } catch (err) {
      if (err?.status && err.status >= 400 && err.status < 500) {
        return { state: "FAILED", reason: err.message || "Provider rejected the payout" };
      }
      return { state: "PROCESSING", providerPayoutId: `pending_${req.requestId}` };
    }
  }
  async status(providerPayoutId) {
    if (providerPayoutId.startsWith("pending_")) return { state: "PROCESSING", providerPayoutId };
    const p = await this.call(`/payouts/${encodeURIComponent(providerPayoutId)}`, "GET");
    return this.mapStatus(p);
  }
};
function getPayoutProvider() {
  const wantsLive = process.env.GOMAA_PAYOUT_MODE === "razorpayx" && process.env.GOMAA_PAYOUT_PROVIDER_ENABLED === "true";
  const keyId = process.env.RAZORPAYX_KEY_ID || process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAYX_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || "";
  const account = process.env.RAZORPAYX_ACCOUNT_NUMBER || "";
  const realKeys = /^rzp_(test|live)_[A-Za-z0-9]{10,}$/.test(keyId) && !keyId.includes("synthetic");
  if (wantsLive && realKeys && keySecret && account) {
    return new RazorpayXProvider(keyId, keySecret, account);
  }
  return new SandboxProvider();
}
function payoutModeReason() {
  const p = getPayoutProvider();
  if (p.mode === "RAZORPAYX") return "Live payouts through RazorpayX";
  return "Sandbox: no real money moves. Set GOMAA_PAYOUT_MODE=razorpayx, GOMAA_PAYOUT_PROVIDER_ENABLED=true, real RazorpayX keys and RAZORPAYX_ACCOUNT_NUMBER to go live.";
}

// server/services/auditService.ts
async function audit(actor, action, targetType, targetId, details) {
  try {
    await prisma.walletAuditLog.create({
      data: {
        actorId: actor.userId ?? null,
        actorName: actor.name,
        actorRole: actor.role,
        action,
        targetType,
        targetId: targetId ?? null,
        details: details ? JSON.parse(JSON.stringify(details)) : void 0
      }
    });
  } catch (err) {
    console.warn(`[audit] ${action} ${targetType}:${targetId ?? "-"} by ${actor.name} (${actor.role}) not saved: ${String(err?.message || err).split("\n").pop()}`);
  }
}
var SYSTEM_ACTOR = { userId: null, name: "System", role: "system" };

// server/services/withdrawalService.ts
var IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
var ACCOUNT = /^\d{9,18}$/;
var VPA = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/;
var MIN_WITHDRAWAL_PAISE = 100n;
function dataKey() {
  const key = process.env.GOMAA_DATA_KEY;
  if (!key && process.env.NODE_ENV === "production") {
    throw new LedgerError("Payout accounts are disabled until GOMAA_DATA_KEY is configured on the server", "CONFLICT");
  }
  return crypto8.createHash("sha256").update(key || JWT_SECRET).digest();
}
function assertPayoutsEnabled() {
  const provider = getPayoutProvider();
  if (provider.mode === "SANDBOX" && process.env.NODE_ENV === "production" && process.env.GOMAA_ALLOW_SANDBOX_PAYOUTS !== "true") {
    throw new LedgerError("Withdrawals are not switched on yet. Please contact the Super Admin.", "CONFLICT");
  }
}
function encrypt(plain) {
  const iv = crypto8.randomBytes(12);
  const c = crypto8.createCipheriv("aes-256-gcm", dataKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}
function decrypt(blob) {
  const [iv, tag, enc] = blob.split(".").map((p) => Buffer.from(p, "base64"));
  const d = crypto8.createDecipheriv("aes-256-gcm", dataKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}
var coolOffHours = () => {
  const fromEnv = process.env.GOMAA_PAYOUT_ACCOUNT_COOLOFF_HOURS;
  if (fromEnv !== void 0 && fromEnv !== "") return Math.max(0, Number(fromEnv) || 0);
  return getPayoutProvider().mode === "SANDBOX" ? 0 : 24;
};
function publicAccount(a) {
  const usableDate = a.usableFrom instanceof Date ? a.usableFrom : new Date(a.usableFrom || Date.now());
  const createdDate = a.createdAt instanceof Date ? a.createdAt : new Date(a.createdAt || Date.now());
  return {
    id: a.id,
    type: a.type,
    holderName: a.holderName,
    label: a.type === "BANK" ? `Bank \u2022\u2022\u2022\u2022${a.accountLast4} (${a.ifsc})` : a.vpa,
    usableFrom: usableDate.toISOString(),
    usableNow: usableDate.getTime() <= Date.now(),
    createdAt: createdDate.toISOString()
  };
}
async function listPayoutAccounts(userId) {
  const rows = await prisma.payoutAccount.findMany({ where: { userId, isActive: true }, orderBy: { createdAt: "desc" } });
  return rows.map(publicAccount);
}
async function addPayoutAccount(userId, input) {
  const type = input?.type === "UPI" ? "UPI" : input?.type === "BANK" ? "BANK" : null;
  if (!type) throw new LedgerError("Choose bank account or UPI", "INVALID");
  const holderName = String(input.holderName || "").trim();
  if (holderName.length < 2 || holderName.length > 80) throw new LedgerError("Enter the account holder's name", "INVALID");
  const count = await prisma.payoutAccount.count({ where: { userId, isActive: true } });
  if (count >= 5) throw new LedgerError("You can keep at most 5 payout accounts. Remove one first.", "CONFLICT");
  const usableFrom = new Date(Date.now() + coolOffHours() * 3600 * 1e3);
  if (type === "BANK") {
    const accountNumber = String(input.accountNumber || "").replace(/\s+/g, "");
    const ifsc = String(input.ifsc || "").trim().toUpperCase();
    if (!ACCOUNT.test(accountNumber)) throw new LedgerError("Account number must be 9 to 18 digits", "INVALID");
    if (!IFSC.test(ifsc)) throw new LedgerError("IFSC looks wrong. It is 4 letters, a zero, then 6 letters or digits", "INVALID");
    const dup2 = await prisma.payoutAccount.findFirst({ where: { userId, isActive: true, ifsc, accountLast4: accountNumber.slice(-4) } });
    if (dup2) throw new LedgerError("This bank account is already saved", "CONFLICT");
    const row2 = await prisma.payoutAccount.create({
      data: { userId, type, holderName, accountLast4: accountNumber.slice(-4), ifsc, accountNumberEnc: encrypt(accountNumber), usableFrom }
    });
    return publicAccount(row2);
  }
  const vpa = String(input.vpa || "").trim().toLowerCase();
  if (!VPA.test(vpa)) throw new LedgerError("UPI ID should look like name@bank", "INVALID");
  const dup = await prisma.payoutAccount.findFirst({ where: { userId, isActive: true, vpa } });
  if (dup) throw new LedgerError("This UPI ID is already saved", "CONFLICT");
  const row = await prisma.payoutAccount.create({ data: { userId, type, holderName, vpa, usableFrom } });
  return publicAccount(row);
}
async function removePayoutAccount(userId, id) {
  const res = await prisma.payoutAccount.updateMany({ where: { id, userId, isActive: true }, data: { isActive: false } });
  if (res.count !== 1) throw new LedgerError("Account not found", "INVALID");
}
async function requestWithdrawalOtp(userId, amountPaise, payoutAccountId) {
  assertPayoutsEnabled();
  await assertCanWithdraw(userId, amountPaise, payoutAccountId);
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new LedgerError("Account not found", "INVALID");
  const recent = await prisma.withdrawalOtp.count({ where: { userId, createdAt: { gt: new Date(Date.now() - 15 * 60 * 1e3) } } });
  if (recent >= 5) throw new LedgerError("Too many codes requested. Wait 15 minutes and try again.", "CONFLICT");
  const otp = crypto8.randomInt(1e5, 1e6).toString();
  await prisma.withdrawalOtp.updateMany({ where: { userId, used: false }, data: { used: true } });
  await prisma.withdrawalOtp.create({
    data: { userId, otpHash: hashOtp(otp), amountPaise, payoutAccountId, expiresAt: new Date(Date.now() + 10 * 60 * 1e3) }
  });
  const detail = inr(amountPaise);
  const waTemplate = (process.env.MSG91_WHATSAPP_OTP_TEMPLATE || "").trim();
  const none = { success: false, error: "not used" };
  const [emailRes, waRes, smsRes] = await Promise.all([
    sendOtpEmail({ toEmail: user.email, userName: user.name, otp, expiryMinutes: 10, purpose: "WITHDRAWAL", detail }).catch((e) => ({ success: false, error: e?.message })),
    user.phone && waTemplate && whatsappConfigured() ? sendWhatsAppTemplate({ toPhone: user.phone, template: waTemplate, vars: [otp], urlButtonValue: otp }).catch((e) => ({ success: false, error: e?.message })) : Promise.resolve(none),
    user.phone && process.env.GOMAA_WITHDRAWAL_OTP_SMS === "true" ? sendOtpSms({ toPhone: user.phone, otp, expiryMinutes: 10, purpose: "WITHDRAWAL" }).catch((e) => ({ success: false, error: e?.message })) : Promise.resolve(none)
  ]);
  const delivered = Boolean(emailRes.success) || Boolean(waRes.success) || Boolean(smsRes.success);
  if (!delivered) {
    if (process.env.NODE_ENV !== "production") return { sent: false, maskedTarget: user.email, devOtp: otp };
    throw new LedgerError("We could not send the verification code. Try again in a moment.", "CONFLICT");
  }
  const digits = String(user.phone || "").replace(/\D/g, "");
  return {
    sent: true,
    maskedTarget: user.email.replace(/^(.).*(@.*)$/, "$1***$2"),
    byEmail: Boolean(emailRes.success),
    byWhatsApp: Boolean(waRes.success),
    bySms: Boolean(smsRes.success),
    maskedPhone: (waRes.success || smsRes.success) && digits.length >= 4 ? `\u2022\u2022\u2022\u2022\u2022\u2022${digits.slice(-4)}` : void 0
  };
}
async function assertCanWithdraw(userId, amountPaise, payoutAccountId) {
  if (amountPaise < MIN_WITHDRAWAL_PAISE) throw new LedgerError("Minimum withdrawal is \u20B91", "INVALID");
  const account = await prisma.payoutAccount.findFirst({ where: { id: payoutAccountId, userId, isActive: true } });
  if (!account) throw new LedgerError("Choose a saved bank account or UPI ID", "INVALID");
  if (account.usableFrom.getTime() > Date.now()) {
    throw new LedgerError(`This account becomes usable on ${account.usableFrom.toLocaleString("en-IN")}`, "CONFLICT");
  }
  const wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet || !wallet.isActive) throw new LedgerError("Wallet is not available", "WALLET_INACTIVE");
  if (BigInt(wallet.balancePaise) < amountPaise) {
    throw new LedgerError(`You can withdraw at most \u20B9${(Number(wallet.balancePaise) / 100).toLocaleString("en-IN")}`, "INSUFFICIENT_FUNDS");
  }
  return { account, wallet };
}
async function consumeOtp(userId, otp, amountPaise, payoutAccountId) {
  const row = await prisma.withdrawalOtp.findFirst({ where: { userId, used: false }, orderBy: { createdAt: "desc" } });
  if (!row || row.expiresAt.getTime() < Date.now()) throw new LedgerError("The code expired. Request a new one.", "CONFLICT");
  if (row.attempts >= 5) throw new LedgerError("Too many wrong codes. Request a new one.", "CONFLICT");
  if (BigInt(row.amountPaise) !== amountPaise || row.payoutAccountId !== payoutAccountId) {
    throw new LedgerError("The code was issued for a different amount or account. Request a new one.", "CONFLICT");
  }
  if (!verifyOtpHash(String(otp || ""), row.otpHash)) {
    await prisma.withdrawalOtp.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    throw new LedgerError("That code is not correct", "INVALID");
  }
  const claimed = await prisma.withdrawalOtp.updateMany({ where: { id: row.id, used: false }, data: { used: true } });
  if (claimed.count !== 1) throw new LedgerError("That code was already used", "CONFLICT");
}
function serializeWithdrawal(w, accountLabel) {
  const reqDate = w.requestedAt instanceof Date ? w.requestedAt : new Date(w.requestedAt || Date.now());
  const compDate = w.completedAt ? w.completedAt instanceof Date ? w.completedAt : new Date(w.completedAt) : null;
  return {
    id: w.id,
    amountPaise: (w.amountPaise ?? 0).toString(),
    amountRupees: Number(w.amountPaise ?? 0) / 100,
    status: w.status,
    mode: w.mode,
    utr: w.utr,
    failureReason: w.failureReason,
    account: accountLabel,
    requestedAt: reqDate.toISOString(),
    completedAt: compDate ? compDate.toISOString() : null
  };
}
async function createWithdrawal(args) {
  assertPayoutsEnabled();
  await ensureSystemWallets();
  const { userId, amountPaise, payoutAccountId, otp, idempotencyKey } = args;
  if (!idempotencyKey) throw new LedgerError("An idempotency key is required", "INVALID");
  const replay = await prisma.withdrawalRequest.findUnique({ where: { idempotencyKey } });
  if (replay) {
    if (replay.userId !== userId) throw new LedgerError("Request not found", "INVALID");
    return { replay: true, withdrawal: serializeWithdrawal(replay) };
  }
  const { account } = await assertCanWithdraw(userId, amountPaise, payoutAccountId);
  await consumeOtp(userId, otp, amountPaise, payoutAccountId);
  const provider = getPayoutProvider();
  const request2 = await runLedgerTx(async (tx) => {
    const wallet = await getUserWallet(tx, userId);
    const hold = await getSystemWallet(tx, "WITHDRAWAL_HOLD");
    const row = await tx.withdrawalRequest.create({
      data: { userId, walletId: wallet.id, payoutAccountId, amountPaise, mode: provider.mode, idempotencyKey }
    });
    const groupId = `wd_${row.id}`;
    await postGroup(
      tx,
      [
        { walletId: wallet.id, type: "DEBIT", amountPaise, purpose: "WITHDRAWAL_HOLD", idempotencyKey: `${groupId}:wallet`, groupId, referenceId: row.id, description: `Withdrawal to ${account.type === "UPI" ? account.vpa : `bank \u2022\u2022\u2022\u2022${account.accountLast4}`}` },
        { walletId: hold.id, type: "CREDIT", amountPaise, purpose: "WITHDRAWAL_HOLD", idempotencyKey: `${groupId}:hold`, groupId, referenceId: row.id, description: `Held for withdrawal ${row.id}` }
      ],
      { balanced: true }
    );
    return row;
  });
  const user = await prisma.user.findUnique({ where: { id: userId } });
  await audit({ userId, name: user?.name || "Unknown", role: { GOSALA_MANAGER: "manager", OPERATIONS_ADMIN: "admin", SUPER_ADMIN: "super_admin", CUSTOMER: "customer", DRIVER: "driver" }[String(user?.role)] || String(user?.role || "") }, "WITHDRAWAL_REQUESTED", "withdrawal", request2.id, { amountRupees: Number(amountPaise) / 100, account: account.type === "UPI" ? account.vpa : `bank \u2022\u2022\u2022\u2022${account.accountLast4}`, mode: provider.mode });
  const target = targetFor(account);
  let outcome;
  try {
    outcome = await provider.send({
      requestId: request2.id,
      amountPaise,
      target,
      contactName: account.holderName,
      contactEmail: user?.email,
      contactPhone: user?.phone?.replace(/\D/g, "").slice(-10),
      existingContactId: account.providerContactId,
      existingFundAccountId: account.providerFundAccountId
    });
  } catch (err) {
    outcome = { state: "PROCESSING", providerPayoutId: `pending_${request2.id}` };
  }
  if (outcome.fundAccountId && !account.providerFundAccountId) {
    await prisma.payoutAccount.update({
      where: { id: account.id },
      data: { providerContactId: outcome.contactId, providerFundAccountId: outcome.fundAccountId }
    });
  }
  const done = await applyOutcome(request2.id, outcome);
  return { replay: false, withdrawal: serializeWithdrawal(done, account.type === "UPI" ? account.vpa : `Bank \u2022\u2022\u2022\u2022${account.accountLast4}`) };
}
async function applyOutcome(requestId, outcome) {
  await ensureSystemWallets();
  if (outcome.state === "PROCESSING") {
    return prisma.withdrawalRequest.update({ where: { id: requestId }, data: { providerPayoutId: outcome.providerPayoutId } });
  }
  let closedNow = false;
  const result = await runLedgerTx(async (tx) => {
    closedNow = false;
    const claimed = await tx.withdrawalRequest.updateMany({
      where: { id: requestId, status: "PROCESSING" },
      data: outcome.state === "PAID" ? { status: "PAID", utr: outcome.utr || null, providerPayoutId: outcome.providerPayoutId, completedAt: /* @__PURE__ */ new Date() } : { status: "FAILED", failureReason: outcome.reason, completedAt: /* @__PURE__ */ new Date() }
    });
    const row = await tx.withdrawalRequest.findUniqueOrThrow({ where: { id: requestId } });
    if (claimed.count !== 1) return row;
    closedNow = true;
    const hold = await getSystemWallet(tx, "WITHDRAWAL_HOLD");
    const groupId = `wdc_${row.id}`;
    void audit(SYSTEM_ACTOR, outcome.state === "PAID" ? "WITHDRAWAL_PAID" : "WITHDRAWAL_FAILED", "withdrawal", row.id, outcome.state === "PAID" ? { utr: outcome.utr } : { reason: outcome.reason });
    if (outcome.state === "PAID") {
      await postGroup(tx, [{ walletId: hold.id, type: "DEBIT", amountPaise: row.amountPaise, purpose: "WITHDRAWAL_PAID", idempotencyKey: `${groupId}:paid`, groupId, referenceId: row.id, description: `Paid out. UTR ${outcome.utr || "pending"}` }]);
    } else {
      await postGroup(
        tx,
        [
          { walletId: hold.id, type: "DEBIT", amountPaise: row.amountPaise, purpose: "WITHDRAWAL_REVERSAL", idempotencyKey: `${groupId}:hold`, groupId, referenceId: row.id, description: `Withdrawal ${row.id} failed` },
          { walletId: row.walletId, type: "CREDIT", amountPaise: row.amountPaise, purpose: "WITHDRAWAL_REVERSAL", idempotencyKey: `${groupId}:wallet`, groupId, referenceId: row.id, description: `Returned: ${outcome.reason}` }
        ],
        { balanced: true }
      );
    }
    return row;
  });
  if (closedNow) {
    const account = await prisma.payoutAccount.findUnique({ where: { id: result.payoutAccountId } }).catch(() => null);
    const label = account ? publicAccount(account).label : "your account";
    void notifyUsers(
      [result.userId],
      outcome.state === "PAID" ? messages.withdrawalPaid(BigInt(result.amountPaise), label, outcome.utr || "") : messages.withdrawalFailed(BigInt(result.amountPaise), outcome.state === "FAILED" ? outcome.reason : "")
    );
  }
  return result;
}
function targetFor(account) {
  return account.type === "BANK" ? { type: "BANK", holderName: account.holderName, accountNumber: decrypt(account.accountNumberEnc), ifsc: account.ifsc } : { type: "UPI", holderName: account.holderName, vpa: account.vpa };
}
async function refreshProcessing(userId) {
  const provider = getPayoutProvider();
  const open = await prisma.withdrawalRequest.findMany({
    where: { status: "PROCESSING", providerPayoutId: { not: null }, ...userId ? { userId } : {} },
    take: 25
  });
  for (const w of open) {
    try {
      let out;
      if (w.providerPayoutId.startsWith("pending_")) {
        if (provider.mode !== "RAZORPAYX" || Date.now() - w.requestedAt.getTime() < 10 * 60 * 1e3) continue;
        const account = await prisma.payoutAccount.findUnique({ where: { id: w.payoutAccountId } });
        const user = await prisma.user.findUnique({ where: { id: w.userId } });
        if (!account) continue;
        out = await provider.send({
          requestId: w.id,
          amountPaise: BigInt(w.amountPaise),
          target: targetFor(account),
          contactName: account.holderName,
          contactEmail: user?.email,
          contactPhone: user?.phone?.replace(/\D/g, "").slice(-10),
          existingContactId: account.providerContactId,
          existingFundAccountId: account.providerFundAccountId
        });
      } else {
        out = await provider.status(w.providerPayoutId);
      }
      if (out.state !== "PROCESSING") await applyOutcome(w.id, out);
      else if (out.providerPayoutId !== w.providerPayoutId) await applyOutcome(w.id, out);
    } catch {
    }
  }
}
async function listWithdrawals(userId, limit = 30) {
  const rows = await prisma.withdrawalRequest.findMany({ where: { userId }, orderBy: { requestedAt: "desc" }, take: Math.min(limit, 100) });
  const accounts = await prisma.payoutAccount.findMany({ where: { id: { in: rows.map((r) => r.payoutAccountId) } } });
  const label = new Map(accounts.map((a) => [a.id, publicAccount(a).label]));
  return rows.map((r) => serializeWithdrawal(r, label.get(r.payoutAccountId)));
}
async function handlePayoutWebhook(eventId, event) {
  const type = String(event?.event || "");
  const entity = event?.payload?.payout?.entity;
  if (!entity?.id) return { ignored: true };
  const seen = await prisma.providerEvent.findUnique({ where: { eventId } });
  if (seen) return { replay: true };
  await prisma.providerEvent.create({ data: { provider: "RAZORPAYX", eventId, eventType: type, payload: event } });
  const w = await prisma.withdrawalRequest.findFirst({
    where: { OR: [{ providerPayoutId: entity.id }, { id: String(entity.reference_id || "") }] }
  });
  if (!w) return { ignored: true };
  if (type === "payout.processed") return applyOutcome(w.id, { state: "PAID", providerPayoutId: entity.id, utr: String(entity.utr || "") });
  if (type === "payout.failed" || type === "payout.rejected" || type === "payout.reversed" || type === "payout.cancelled") {
    return applyOutcome(w.id, { state: "FAILED", reason: entity.failure_reason || entity.status_details?.description || type });
  }
  return applyOutcome(w.id, { state: "PROCESSING", providerPayoutId: entity.id });
}

// server/walletRoutes.ts
var ok = (body = {}, status = 200) => ({ status, body: { ok: true, ...body } });
var fail = (status, error) => ({ status, body: { ok: false, error } });
var rupees = (p) => Number(p) / 100;
var iso = (d) => d ? d.toISOString() : null;
function parseJson(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function toPaise(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const paise = Math.round(n * 100);
  if (!Number.isSafeInteger(paise)) return null;
  return BigInt(paise);
}
function actorOf(user) {
  return { userId: user.userId, name: user.name };
}
function serializeSettlement(s, extra = {}) {
  return {
    id: s.id,
    bookingId: s.bookingId,
    gosalaId: s.gosalaId,
    gosalaName: s.gosalaName,
    status: s.status,
    paymentSource: s.paymentSource,
    grossRupees: rupees(s.grossPaise),
    taxRupees: rupees(s.taxPaise),
    platformRupees: rupees(s.platformPaise),
    adminRupees: rupees(s.adminPaise),
    managerRupees: rupees(s.managerPaise),
    platformPct: s.platformBp / 100,
    adminPct: s.adminBp / 100,
    managerPct: s.managerBp / 100,
    paidAt: iso(s.paidAt),
    eligibleAt: iso(s.eligibleAt),
    decidedByName: s.decidedByName,
    decidedAt: iso(s.decidedAt),
    decisionNote: s.decisionNote,
    ...extra
  };
}
function mapLedgerError(err) {
  if (err instanceof LedgerError || err?.name === "LedgerError" || err?.code === "CONFLICT" || err?.code === "INVALID" || err?.code === "INSUFFICIENT_FUNDS") {
    const status = err.code === "INSUFFICIENT_FUNDS" ? 402 : err.code === "CONFLICT" ? 409 : 400;
    return fail(status, err.message);
  }
  console.error("[wallet] unexpected error:", err);
  return fail(500, err?.message || "Something went wrong while handling the wallet request");
}
async function gosalasFor(user) {
  const r = (user.role || "").toLowerCase() === "gosala_manager" ? "manager" : (user.role || "").toLowerCase() === "operations_admin" ? "admin" : (user.role || "").toLowerCase();
  if (r === "super_admin") return prisma.gosala.findMany({ where: { isActive: true }, orderBy: { name: "asc" } });
  if (r === "admin") {
    const adminEmail = (user.email || "").toLowerCase().trim();
    const allGosalas = await prisma.gosala.findMany({ where: { isActive: true }, orderBy: { name: "asc" } });
    return allGosalas.filter((g) => {
      const gEmail = (g.adminEmail || "").toLowerCase().trim();
      const gAdminId = g.adminId;
      return gAdminId ? gAdminId === user.userId : Boolean(adminEmail && gEmail === adminEmail);
    });
  }
  if (r === "manager") {
    const assignments = await prisma.gosalaManagerAssignment.findMany({
      where: { userId: user.userId, status: "Active" },
      include: { gosala: true }
    });
    const matched = assignments.map((assignment) => assignment.gosala).filter((gosala) => gosala.isActive);
    if (matched.length > 0) return matched;
    const allGosalas = await prisma.gosala.findMany({ where: { isActive: true }, orderBy: { name: "asc" } });
    return allGosalas.filter((g) => {
      const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : {};
      return !meta.isActingManager && (meta.managerId === user.userId || Boolean(user.uniqueId && meta.managerId === user.uniqueId));
    });
  }
  return [];
}
async function walletSummary(userId, role) {
  const r = (role || "").toLowerCase() === "gosala_manager" ? "manager" : (role || "").toLowerCase() === "operations_admin" ? "admin" : (role || "").toLowerCase();
  const earnsFrom = async () => {
    if (r === "admin") return (await prisma.gosala.findMany({ where: { adminId: userId }, select: { id: true } })).map((g) => g.id);
    if (r === "manager") {
      const direct = (await prisma.gosalaManagerAssignment.findMany({ where: { userId, status: "Active" }, select: { gosalaId: true } })).map((a) => a.gosalaId);
      if (direct.length > 0) return direct;
      const allG = await prisma.gosala.findMany({ where: { isActive: true }, select: { id: true, adminId: true, metadata: true } });
      return allG.filter((g) => {
        const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : {};
        return meta.managerId === userId || g.adminId === userId;
      }).map((g) => g.id);
    }
    return [];
  };
  let wallet = await prisma.wallet.findUnique({ where: { userId } });
  if (!wallet && userId) {
    try {
      wallet = await prisma.wallet.create({
        data: {
          userId,
          balancePaise: 0n,
          currency: "INR",
          isActive: true
        }
      });
    } catch {
      wallet = await prisma.wallet.findUnique({ where: { userId } });
    }
  }
  const [gosalaIds, processing] = await Promise.all([
    earnsFrom(),
    prisma.withdrawalRequest.aggregate({ where: { userId, status: "PROCESSING" }, _sum: { amountPaise: true } }).catch(() => ({ _sum: { amountPaise: null } }))
  ]);
  const available = wallet?.balancePaise !== null && wallet?.balancePaise !== void 0 ? BigInt(wallet.balancePaise) : 0n;
  const [rows, txs, adminGosalas, activeAssignments] = await Promise.all([
    gosalaIds.length ? prisma.bookingSettlement.findMany({ where: { gosalaId: { in: gosalaIds }, status: { in: ["HELD", "READY_FOR_APPROVAL"] } }, orderBy: { eligibleAt: "asc" }, take: 200 }).catch(() => []) : Promise.resolve([]),
    wallet ? prisma.walletTransaction.findMany({ where: { walletId: wallet.id }, orderBy: { createdAt: "desc" }, take: 40 }).catch(() => []) : Promise.resolve([]),
    r === "admin" && gosalaIds.length ? prisma.gosala.findMany({ where: { id: { in: gosalaIds } }, select: { id: true, adminId: true } }).catch(() => []) : Promise.resolve([]),
    r === "manager" && gosalaIds.length ? prisma.gosalaManagerAssignment.findMany({ where: { gosalaId: { in: gosalaIds }, status: "Active" }, select: { gosalaId: true } }).catch(() => []) : Promise.resolve([])
  ]);
  const people = /* @__PURE__ */ new Map();
  if (r === "admin") {
    for (const g of adminGosalas) people.set(g.id, 1);
  } else {
    for (const a of activeAssignments) {
      people.set(a.gosalaId, (people.get(a.gosalaId) || 0) + 1);
    }
  }
  const earnsFromNames = gosalaIds.length ? (await prisma.gosala.findMany({ where: { id: { in: gosalaIds } }, select: { name: true }, orderBy: { name: "asc" } }).catch(() => [])).map((g) => g.name) : [];
  const upcoming = rows.map((s) => {
    const rawTotal = r === "admin" ? s.adminPaise : s.managerPaise;
    const totalPaise = rawTotal !== null && rawTotal !== void 0 ? BigInt(rawTotal) : 0n;
    const divisor = BigInt(Math.max(1, people.get(s.gosalaId) ?? 1));
    const myPaise = divisor > 0n ? totalPaise / divisor : totalPaise;
    return {
      settlementId: s.id,
      bookingId: s.bookingId,
      gosalaName: s.gosalaName,
      status: s.status,
      myRupees: rupees(myPaise),
      eligibleAt: iso(s.eligibleAt)
    };
  });
  const coming = upcoming.reduce((sum, u) => sum + Math.round(u.myRupees * 100), 0);
  const inTransit = processing._sum.amountPaise ? BigInt(processing._sum.amountPaise) : 0n;
  return {
    earnsFrom: earnsFromNames,
    availableRupees: rupees(available),
    comingRupees: coming / 100,
    inTransitRupees: rupees(inTransit),
    upcoming,
    transactions: txs.map((t) => ({
      id: t.id,
      type: t.type,
      purpose: t.purpose,
      amountRupees: t.amountPaise !== null && t.amountPaise !== void 0 ? rupees(t.amountPaise) : 0,
      balanceAfterRupees: t.balanceAfter !== null && t.balanceAfter !== void 0 ? rupees(t.balanceAfter) : 0,
      bookingId: t.bookingId,
      description: t.description,
      createdAt: t.createdAt ? t.createdAt.toISOString() : (/* @__PURE__ */ new Date()).toISOString()
    }))
  };
}
async function notifyRole(channel, role, title, message) {
  try {
    wsHub.broadcastToChannel(channel, "ROLE_ALERT", { targetRole: role, title, message, priority: "NORMAL", timestamp: (/* @__PURE__ */ new Date()).toISOString() });
  } catch {
  }
}
async function handleWalletRoutes(args) {
  const { method, pathname, query, rawBody, headers, authUser } = args;
  if (method === "POST" && pathname === "/api/webhooks/razorpayx") {
    const sig = String(headers?.["x-razorpay-signature"] || headers?.["X-Razorpay-Signature"] || "");
    const eventId = String(headers?.["x-razorpay-event-id"] || headers?.["X-Razorpay-Event-Id"] || "");
    const secret = process.env.RAZORPAYX_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) return fail(503, "Webhook secret is not configured");
    if (!eventId) return fail(400, "Missing event id");
    let valid = false;
    try {
      valid = verifyWebhookSignature(rawBody, sig, secret);
    } catch {
      valid = false;
    }
    if (!valid) return fail(401, "Invalid webhook signature");
    try {
      await handlePayoutWebhook(eventId, parseJson(rawBody));
      return ok();
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if ((method === "GET" || method === "POST") && pathname === "/api/jobs/settlement-maturity") {
    const secret = process.env.CRON_SECRET;
    const given = String(headers?.authorization || headers?.Authorization || "");
    if (!secret || given.length !== `Bearer ${secret}`.length || !crypto9.timingSafeEqual(Buffer.from(given), Buffer.from(`Bearer ${secret}`))) {
      return fail(401, "Unauthorized");
    }
    const moved = await runMaturity();
    await refreshProcessing();
    return ok(moved);
  }
  if (!authUser) return null;
  const roleNorm = (authUser.role || "").toLowerCase() === "gosala_manager" || (authUser.dbRole || "").toLowerCase() === "gosala_manager" ? "manager" : (authUser.role || "").toLowerCase() === "operations_admin" || (authUser.dbRole || "").toLowerCase() === "operations_admin" ? "admin" : (authUser.role || "").toLowerCase();
  const isSA = roleNorm === "super_admin" || (authUser.dbRole || "").toLowerCase() === "super_admin";
  const isAdmin = roleNorm === "admin";
  const isManager = roleNorm === "manager";
  if (method === "GET" && pathname === "/api/wallet/me") {
    if (!isAdmin && !isManager) return fail(403, "Only Operations Admins and Managers have an earnings wallet");
    try {
      const summaryPromise = walletSummary(authUser.userId, roleNorm).catch((wErr) => {
        console.error("[walletSummary] Error:", wErr?.stack || wErr);
        return {
          earnsFrom: authUser.gosalaNames || [],
          availableRupees: 0,
          comingRupees: 0,
          inTransitRupees: 0,
          upcoming: [],
          transactions: []
        };
      });
      const accountsPromise = listPayoutAccounts(authUser.userId).catch(() => []);
      const withdrawalsPromise = listWithdrawals(authUser.userId).catch(() => []);
      const cfgPromise = getWalletConfig().catch(() => ({ settlementDelayDays: 2, platformBp: 2e3 }));
      const refreshPromise = refreshProcessing(authUser.userId).catch(() => {
      });
      const [summary, accounts, withdrawals, cfg] = await Promise.all([
        summaryPromise,
        accountsPromise,
        withdrawalsPromise,
        cfgPromise,
        refreshPromise
      ]);
      return ok({ ...summary, accounts, withdrawals, payoutMode: getPayoutProvider().mode, payoutModeNote: payoutModeReason(), delayDays: cfg?.settlementDelayDays || 2 });
    } catch (err) {
      console.error("[wallet] unexpected error in GET /api/wallet/me:", err?.stack || err);
      return mapLedgerError(err);
    }
  }
  if (pathname === "/api/payout-accounts") {
    if (!isAdmin && !isManager) return fail(403, "Only Operations Admins and Managers can save payout accounts");
    try {
      if (method === "GET") return ok({ accounts: await listPayoutAccounts(authUser.userId) });
      if (method === "POST") {
        const account = await addPayoutAccount(authUser.userId, parseJson(rawBody));
        void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "PAYOUT_ACCOUNT_ADDED", "payout_account", account.id, { type: account.type, label: account.label });
        void notifyUsers([authUser.userId], messages.payoutAccountChanged(true, account.label));
        return ok({ account }, 201);
      }
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  const acctDel = pathname.match(/^\/api\/payout-accounts\/([^/]+)$/);
  if (method === "DELETE" && acctDel) {
    if (!isAdmin && !isManager) return fail(403, "Not allowed");
    try {
      const before = (await listPayoutAccounts(authUser.userId)).find((a) => a.id === acctDel[1]);
      await removePayoutAccount(authUser.userId, acctDel[1]);
      void notifyUsers([authUser.userId], messages.payoutAccountChanged(false, before?.label || "a payout account"));
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "PAYOUT_ACCOUNT_REMOVED", "payout_account", acctDel[1]);
      return ok();
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "POST" && pathname === "/api/withdrawals/otp") {
    if (!isAdmin && !isManager) return fail(403, "Not allowed");
    const b = parseJson(rawBody);
    const amountPaise = toPaise(b.amountRupees);
    if (!amountPaise) return fail(400, "Enter an amount greater than zero");
    try {
      const otpRes = await requestWithdrawalOtp(authUser.userId, amountPaise, String(b.payoutAccountId || ""));
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "WITHDRAWAL_CODE_SENT", "payout_account", String(b.payoutAccountId || ""), { amountRupees: b.amountRupees });
      return ok(otpRes);
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (pathname === "/api/withdrawals") {
    if (!isAdmin && !isManager) return fail(403, "Not allowed");
    try {
      if (method === "GET") {
        await refreshProcessing(authUser.userId);
        return ok({ withdrawals: await listWithdrawals(authUser.userId, Number(query.get("limit")) || 30) });
      }
      if (method === "POST") {
        const b = parseJson(rawBody);
        const amountPaise = toPaise(b.amountRupees);
        if (!amountPaise) return fail(400, "Enter an amount greater than zero");
        const res = await createWithdrawal({
          userId: authUser.userId,
          amountPaise,
          payoutAccountId: String(b.payoutAccountId || ""),
          otp: String(b.otp || ""),
          idempotencyKey: String(b.idempotencyKey || "")
        });
        return ok(res, res.replay ? 200 : 201);
      }
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "GET" && pathname === "/api/split-policy") {
    if (!isAdmin && !isSA) return fail(403, "Only the Operations Admin and Super Admin can view split policy");
    try {
      const [cfg, gosalas, policyRows, requests] = await Promise.all([
        getWalletConfig(),
        gosalasFor(authUser),
        prisma.splitPolicy.findMany(),
        prisma.splitPolicyRequest.findMany({ where: isSA ? {} : { requestedById: authUser.userId }, orderBy: { createdAt: "desc" }, take: 50 })
      ]);
      const byKey = new Map(policyRows.map((p) => [p.policyKey, p.managerBp]));
      const def = byKey.get("DEFAULT");
      const rows = gosalas.map((g) => {
        const own = byKey.get(g.id);
        const managerBp = own ?? def ?? DEFAULT_MANAGER_BP;
        const fixed = isFixedCommission(g.commissionType);
        const platformBp = getPlatformBpFor(g, cfg.platformBp);
        return {
          gosalaId: g.id,
          gosalaName: g.name,
          managerPct: managerBp / 100,
          adminPct: fixed ? null : Math.max(0, BP_TOTAL - platformBp - managerBp) / 100,
          platformPct: fixed ? null : platformBp / 100,
          platformFixedRupees: fixed ? g.commissionValue ?? 400 : null,
          isDefault: own === void 0
        };
      });
      return ok({
        platformPct: cfg.platformBp / 100,
        defaultManagerPct: (def ?? DEFAULT_MANAGER_BP) / 100,
        policies: rows,
        requests: requests.map((r) => ({
          id: r.id,
          gosalaId: r.gosalaId,
          gosalaName: r.gosalaName,
          currentManagerPct: (r.currentManagerBp ?? 0) / 100,
          proposedManagerPct: r.proposedManagerBp / 100,
          status: r.status,
          requestedByName: r.requestedByName,
          reason: r.reason,
          decidedByName: r.decidedByName,
          decisionNote: r.decisionNote,
          createdAt: r.createdAt.toISOString(),
          decidedAt: iso(r.decidedAt)
        }))
      });
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "POST" && pathname === "/api/split-policy/requests") {
    if (!isAdmin) return fail(403, "Only the Operations Admin proposes manager percentages. Super Admin sets them directly.");
    const b = parseJson(rawBody);
    const managerBp = Math.round(Number(b.managerPct) * 100);
    if (!Number.isFinite(managerBp)) return fail(400, "Enter the manager percentage");
    try {
      const allowed = await gosalasFor(authUser);
      if (!allowed.some((g) => g.id === String(b.gosalaId))) return fail(403, "You can only request changes for gaushalas you govern");
      const r = await requestSplitChange({ actor: actorOf(authUser), gosalaId: String(b.gosalaId), managerBp, reason: b.reason });
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "SPLIT_CHANGE_REQUESTED", "split_request", r.id, { gosala: r.gosalaName, from: (r.currentManagerBp ?? 0) / 100, to: r.proposedManagerBp / 100, reason: r.reason });
      void notifySuperAdmins(messages.splitRequested(r.requestedByName, r.gosalaName || "a gaushala", (r.currentManagerBp ?? 0) / 100, r.proposedManagerBp / 100, r.reason));
      void notifyRole("channel:super_admin", "SUPER_ADMIN", "Manager share change waiting", `${r.requestedByName} proposed ${r.proposedManagerBp / 100}% for the manager at ${r.gosalaName}.`);
      return ok({ requestId: r.id }, 201);
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  const saPaths = pathname.startsWith("/api/superadmin/");
  if (saPaths && !isSA) return fail(403, "Only the Super Admin can do this");
  if (method === "GET" && pathname === "/api/superadmin/wallet") {
    try {
      await ensureSystemWallets();
      await runMaturity();
      const sys = await prisma.wallet.findMany({ where: { systemKey: { not: null } } });
      const bal = (k) => rupees(BigInt(sys.find((w) => w.systemKey === k)?.balancePaise ?? 0));
      const counts = await prisma.bookingSettlement.groupBy({ by: ["status"], _count: { _all: true }, _sum: { grossPaise: true } });
      const cfg = await getWalletConfig();
      return ok({
        escrowRupees: bal("ESCROW"),
        platformRupees: bal("PLATFORM"),
        taxRupees: bal("TAX"),
        withdrawalHoldRupees: bal("WITHDRAWAL_HOLD"),
        platformPct: cfg.platformBp / 100,
        delayDays: cfg.settlementDelayDays,
        byStatus: counts.map((c) => ({ status: c.status, count: c._count._all, grossRupees: rupees(c._sum.grossPaise ?? 0n) })),
        payoutMode: getPayoutProvider().mode,
        payoutModeNote: payoutModeReason()
      });
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "GET" && pathname === "/api/superadmin/settlements") {
    try {
      await runMaturity();
      const status = query.get("status");
      const rows = await prisma.bookingSettlement.findMany({
        where: status ? { status } : {},
        orderBy: [{ eligibleAt: "asc" }],
        take: Math.min(Number(query.get("limit")) || 100, 300)
      });
      const bookings = await prisma.booking.findMany({
        where: { id: { in: rows.map((r) => r.bookingId) } },
        select: { id: true, status: true, customerName: true, bookingDate: true }
      });
      const byId = new Map(bookings.map((b) => [b.id, b]));
      const settlements = rows.map(
        (s) => serializeSettlement(s, {
          bookingStatus: byId.get(s.bookingId)?.status ?? null,
          customerName: byId.get(s.bookingId)?.customerName ?? null,
          bookingDate: byId.get(s.bookingId)?.bookingDate ?? null
        })
      );
      return ok({ settlements });
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "POST" && pathname === "/api/superadmin/settlements/approve") {
    const b = parseJson(rawBody);
    const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 100) : [];
    if (!ids.length) return fail(400, "Choose at least one settlement");
    const released = [];
    const failed = [];
    for (const id of ids) {
      try {
        const r = await approveSettlement(id, actorOf(authUser), b.note);
        released.push(id);
        if (!r.replay) void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "SETTLEMENT_APPROVED", "settlement", id, { releaseGroupId: r.releaseGroupId });
        if (!r.replay) {
          void (async () => {
            const rel = await getReleaseCredits(id);
            if (!rel) return;
            for (const c of rel.credits) void notifyUsers([c.userId], messages.earningsReleased(c.amountPaise, rel.bookingId, rel.gosalaName));
          })();
        }
      } catch (err) {
        const errorMsg = err?.message || String(err) || "Could not release this settlement";
        failed.push({ id, error: errorMsg });
        console.error("[approve] Settlement approval failed:", id, err);
      }
    }
    if (released.length) {
      void notifyRole("channel:admin", "OPERATIONS_ADMIN", "Earnings released", `${released.length} settlement(s) were approved and credited to wallets.`);
      void notifyRole("channel:manager", "GOSALA_MANAGER", "Earnings released", `${released.length} settlement(s) were approved and credited to wallets.`);
    }
    if (failed.length && !released.length) {
      return { status: 409, body: { ok: false, error: failed[0]?.error, released, failed } };
    }
    return ok({ released, failed });
  }
  const rejectMatch = pathname.match(/^\/api\/superadmin\/settlements\/([^/]+)\/(reject|refund)$/);
  if (method === "POST" && rejectMatch) {
    const b = parseJson(rawBody);
    try {
      if (rejectMatch[2] === "reject") await rejectSettlement(rejectMatch[1], actorOf(authUser), String(b.note || ""));
      else await refundSettlement(rejectMatch[1], actorOf(authUser), String(b.note || ""));
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, rejectMatch[2] === "reject" ? "SETTLEMENT_REJECTED" : "SETTLEMENT_REFUNDED", "settlement", rejectMatch[1], { note: String(b.note || "") });
      return ok();
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "POST" && pathname === "/api/superadmin/settlements/backfill") {
    try {
      const res = await backfillSettlements();
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "SETTLEMENTS_IMPORTED", "settlement", null, res);
      return ok(res);
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "PUT" && pathname === "/api/superadmin/wallet-config") {
    const b = parseJson(rawBody);
    try {
      const row = await setPlatformBp(Math.round(Number(b.platformPct) * 100), actorOf(authUser));
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "PLATFORM_PERCENT_CHANGED", "wallet_config", "1", { platformPct: row.platformBp / 100 });
      return ok({ platformPct: row.platformBp / 100 });
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "PUT" && pathname === "/api/superadmin/split-policy") {
    const b = parseJson(rawBody);
    try {
      await setSplitPolicyDirect({ actor: actorOf(authUser), policyKey: String(b.policyKey || "DEFAULT"), managerBp: Math.round(Number(b.managerPct) * 100) });
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, "SPLIT_POLICY_SET", "split_policy", String(b.policyKey || "DEFAULT"), { managerPct: Number(b.managerPct) });
      return ok();
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  const decideMatch = pathname.match(/^\/api\/superadmin\/split-requests\/([^/]+)\/decide$/);
  if (method === "POST" && decideMatch) {
    const b = parseJson(rawBody);
    try {
      await decideSplitChange(decideMatch[1], actorOf(authUser), b.approve === true, b.note);
      void (async () => {
        const req = await prisma.splitPolicyRequest.findUnique({ where: { id: decideMatch[1] } });
        if (req) void notifyUsers([req.requestedById], messages.splitDecided(req.gosalaName || "your gaushala", req.proposedManagerBp / 100, b.approve === true, b.note));
      })();
      void audit({ userId: authUser.userId, name: authUser.name, role: authUser.role }, b.approve === true ? "SPLIT_CHANGE_APPROVED" : "SPLIT_CHANGE_DECLINED", "split_request", decideMatch[1], { note: b.note ?? null });
      return ok();
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  if (method === "GET" && pathname === "/api/superadmin/audit-log") {
    try {
      const rows = await prisma.walletAuditLog.findMany({ orderBy: { createdAt: "desc" }, take: Math.min(Number(query.get("limit")) || 200, 500) });
      return ok({ entries: rows.map((r) => ({ id: r.id, at: r.createdAt.toISOString(), actor: r.actorName, role: r.actorRole, action: r.action, targetType: r.targetType, targetId: r.targetId, details: r.details })) });
    } catch (err) {
      if (err?.code === "P2021" || /wallet_audit_logs/.test(String(err?.message))) {
        return fail(503, "The audit log table has not been created yet. Run: npx prisma db execute --file prisma/sql/2_wallet_hardening.sql");
      }
      return mapLedgerError(err);
    }
  }
  if (method === "GET" && pathname === "/api/superadmin/reconciliation") {
    try {
      return ok(await reconcile());
    } catch (err) {
      return mapLedgerError(err);
    }
  }
  return null;
}
async function reconcile() {
  const wallets = await prisma.wallet.findMany();
  const sums = await prisma.walletTransaction.groupBy({ by: ["walletId", "type"], where: { status: "SUCCESS" }, _sum: { amountPaise: true } });
  const delta = /* @__PURE__ */ new Map();
  for (const s of sums) {
    const v = s._sum.amountPaise ? BigInt(s._sum.amountPaise) : 0n;
    delta.set(s.walletId, (delta.get(s.walletId) ?? 0n) + (s.type === "CREDIT" ? v : -v));
  }
  const walletMismatches = wallets.filter((w) => BigInt(w.balancePaise) !== (delta.get(w.id) ?? 0n)).map((w) => ({ walletId: w.id, kind: w.kind, storedRupees: rupees(BigInt(w.balancePaise)), fromEntriesRupees: rupees(delta.get(w.id) ?? 0n) }));
  const allGroups = await prisma.walletTransaction.groupBy({
    by: ["groupId", "type"],
    where: { groupId: { not: null }, status: "SUCCESS" },
    _sum: { amountPaise: true }
  });
  const mustBalance = /^(rel_|ref_|wd_)/;
  const net = /* @__PURE__ */ new Map();
  for (const r of allGroups) {
    if (!r.groupId || !mustBalance.test(r.groupId)) continue;
    const v = r._sum.amountPaise ? BigInt(r._sum.amountPaise) : 0n;
    net.set(r.groupId, (net.get(r.groupId) ?? 0n) + (r.type === "CREDIT" ? v : -v));
  }
  const unbalancedGroups = [...net.entries()].filter(([, v]) => v !== 0n).map(([groupId, v]) => ({ groupId, differenceRupees: rupees(v) }));
  const escrow = wallets.find((w) => w.systemKey === "ESCROW");
  const waiting = await prisma.bookingSettlement.aggregate({
    where: { status: { in: ["HELD", "READY_FOR_APPROVAL", "REJECTED"] } },
    _sum: { grossPaise: true }
  });
  const escrowBal = escrow ? BigInt(escrow.balancePaise) : 0n;
  const waitingPaise = waiting._sum.grossPaise ? BigInt(waiting._sum.grossPaise) : 0n;
  return {
    walletMismatches,
    unbalancedGroups,
    escrow: { balanceRupees: rupees(escrowBal), waitingSettlementsRupees: rupees(waitingPaise), matches: escrowBal === waitingPaise },
    healthy: walletMismatches.length === 0 && unbalancedGroups.length === 0 && escrowBal === waitingPaise
  };
}

// server/routingService.ts
var routeCache = /* @__PURE__ */ new Map();
var CACHE_TTL_MS = 2 * 60 * 60 * 1e3;
async function getOrFetchRoadRoute(origin, destination, options = {}) {
  const cacheKey = `${origin[0].toFixed(4)},${origin[1].toFixed(4)}->${destination[0].toFixed(4)},${destination[1].toFixed(4)}`;
  const existing = routeCache.get(cacheKey);
  if (existing && Date.now() - existing.cachedAt < CACHE_TTL_MS && (options.allowFallback !== false || !existing.isFallback)) {
    return existing;
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4e3);
    const url = `https://router.project-osrm.org/route/v1/driving/${origin[1]},${origin[0]};${destination[1]},${destination[0]}?overview=full&geometries=geojson`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json();
      if (data.code === "Ok" && data.routes && data.routes.length > 0) {
        const route = data.routes[0];
        const coordinates = route.geometry.coordinates.map(
          (c) => [c[1], c[0]]
        );
        const cached = {
          coordinates,
          distanceKm: Math.round(route.distance / 1e3 * 10) / 10,
          durationMin: Math.max(1, Math.round(route.duration / 60)),
          summary: route.legs?.[0]?.summary || "City Roadway",
          cachedAt: Date.now(),
          isFallback: false
        };
        routeCache.set(cacheKey, cached);
        return cached;
      }
    }
  } catch (err) {
    console.warn(
      "Server OSRM fetch failed, generating fallback arterial path:",
      err
    );
  }
  if (options.allowFallback === false) {
    throw new Error("Road distance could not be verified");
  }
  const midLat = (origin[0] + destination[0]) / 2;
  const midLng = (origin[1] + destination[1]) / 2;
  const fallbackCoords = [origin, [midLat, midLng], destination];
  const fallback = {
    coordinates: fallbackCoords,
    distanceKm: 6.5,
    durationMin: 12,
    summary: "Arterial Corridors",
    cachedAt: Date.now(),
    isFallback: true
  };
  routeCache.set(cacheKey, fallback);
  return fallback;
}

// server/router.ts
async function canManageCustodian(actor, managerId) {
  if (actor?.role === "super_admin") return true;
  if (actor?.role !== "admin") return false;
  const [portfolio, assignments] = await Promise.all([
    gosalasFor(actor),
    prisma.gosalaManagerAssignment.findMany({ where: { userId: managerId }, select: { gosalaId: true } })
  ]);
  const ids = new Set(portfolio.map((g) => g.id));
  return assignments.length > 0 && assignments.every((assignment) => ids.has(assignment.gosalaId));
}
async function canOperateBooking(actor, booking) {
  if (actor?.role === "super_admin") return true;
  if (actor?.role === "driver") return booking.driverId === actor.userId;
  if (actor?.role !== "admin" && actor?.role !== "manager") return false;
  return (await gosalasFor(actor)).some((g) => g.id === booking.gosalaId);
}
var driverLiveLocations = /* @__PURE__ */ new Map();
function parseUrl(url) {
  const [rawPath, search] = (url || "").split("?");
  let pathname = rawPath || "/";
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.replace(/\/+$/, "");
  }
  const query = new URLSearchParams(search || "");
  return { pathname, query };
}
function toMinutes(t) {
  if (!t) return 0;
  const clean = t.trim().toUpperCase();
  const isPM = clean.endsWith("PM");
  const isAM = clean.endsWith("AM");
  const raw = clean.replace(/[A-Z]/g, "").trim();
  const [hStr, mStr] = raw.split(":");
  let h = parseInt(hStr, 10) || 0;
  const m = parseInt(mStr, 10) || 0;
  if (isPM && h < 12) h += 12;
  if (isAM && h === 12) h = 0;
  return h * 60 + m;
}
function validSlotTime(time, duration) {
  if (typeof time !== "string" || !/^(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[AP]M)?$/i.test(time)) return false;
  if (/[AP]M$/i.test(time) && (parseInt(time, 10) < 1 || parseInt(time, 10) > 12)) return false;
  return Number.isInteger(duration) && duration > 0 && duration <= 480 && toMinutes(time) + duration <= 1440;
}
async function checkAnimalSlot(db, animalId, dates, startTime, duration, customerId) {
  const animal = await db.animal.findUnique({ where: { id: animalId }, include: { gosala: true } });
  if (!animal || !animal.gosala.isActive || !canScheduleAnimal(animal)) {
    return { available: false, status: "Blocked", reason: "Animal is unavailable for booking" };
  }
  const start = toMinutes(startTime);
  const end = start + duration;
  const [blocks, holds, bookings, pricing] = await Promise.all([
    db.animalScheduleBlock.findMany({ where: { animalId, date: { in: dates } } }),
    db.temporarySlotHold.findMany({ where: { animalId, date: { in: dates }, status: "ACTIVE", expiresAt: { gt: /* @__PURE__ */ new Date() } } }),
    db.booking.findMany({ where: { animalId, bookingDate: { in: dates }, status: { notIn: ["REJECTED", "CANCELLED"] } } }),
    db.masterPricingConfig.findFirst({ select: { bufferMin: true } })
  ]);
  const overlaps = (from, until) => start < until && end > from;
  const block = blocks.find((row) => overlaps(toMinutes(row.timeSlot), toMinutes(row.timeSlot) + 60));
  if (block) return { available: false, status: "Blocked", reason: block.reason || "This slot is blocked for animal welfare" };
  const hold = holds.find((row) => (!customerId || row.customerId !== customerId) && overlaps(toMinutes(row.startTime), toMinutes(row.startTime) + row.durationMin));
  if (hold) return { available: false, status: "Held", reason: "This slot is already held by another devotee" };
  const welfare = serializeAnimal(animal);
  if (bookings.length >= welfare.maxDailyTrips) {
    return { available: false, status: "Blocked", reason: "The animal has reached its daily welfare limit" };
  }
  const booking = bookings.find((row) => overlaps(toMinutes(row.startTime), toMinutes(row.endTime)));
  if (booking) return { available: false, status: "Booked", reason: "This slot is already booked" };
  const buffered = bookings.some((row) => overlaps(
    toMinutes(row.startTime) - (pricing?.bufferMin ?? 30),
    toMinutes(row.endTime) + welfare.cooldownMinutes
  ));
  if (buffered) return { available: false, status: "Buffer", reason: "The animal needs preparation or rest time between bookings" };
  return { available: true, status: "Available" };
}
function toFrontendStatus(s) {
  switch (s) {
    case "PAYMENT_VERIFIED":
      return "Payment Verified";
    case "MANAGER_REVIEW":
      return "Manager Review";
    case "MANAGER_CONFIRMED":
      return "Manager Confirmed";
    case "ADMIN_REVIEW":
      return "Admin Review";
    case "CONFIRMED":
      return "Confirmed";
    case "IN_SERVICE":
      return "In Service";
    case "COMPLETED":
      return "Completed";
    case "REJECTED":
    case "DECLINED":
      return "Rejected";
    case "CANCELLED":
      return "Cancelled";
    case "REFUNDED":
      return "Refunded";
    default:
      return s;
  }
}
function toPrismaStatus(s) {
  switch (s) {
    case "Payment Verified":
      return "PAYMENT_VERIFIED";
    case "Manager Review":
      return "MANAGER_REVIEW";
    case "Manager Confirmed":
      return "MANAGER_CONFIRMED";
    case "Admin Review":
      return "ADMIN_REVIEW";
    case "Confirmed":
      return "CONFIRMED";
    case "In Service":
      return "IN_SERVICE";
    case "Completed":
      return "COMPLETED";
    case "Rejected":
      return "REJECTED";
    case "Cancelled":
      return "CANCELLED";
    default:
      return s;
  }
}
function normalizeDateStr(d) {
  if (!d) return "";
  if (d instanceof Date) {
    return d.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric"
    });
  }
  const s = String(d).trim();
  const match = s.match(/^0*(\d+)[-\s]+([A-Za-z]+)[-\s]+(\d{4})$/);
  if (match) {
    return `${parseInt(match[1], 10)} ${match[2]} ${match[3]}`;
  }
  const parts = s.split(/[\s-]+/);
  if (parts.length === 3) {
    const day = parseInt(parts[0], 10);
    if (!isNaN(day)) return `${day} ${parts[1]} ${parts[2]}`;
  }
  return s;
}
function expandDateCandidates(input) {
  if (!input) return [];
  const s = String(input).replace(/\+/g, " ").trim();
  const set = /* @__PURE__ */ new Set([s]);
  const normalized = normalizeDateStr(s);
  if (normalized) set.add(normalized);
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    const yyyy = parsed.getFullYear();
    const mm = String(parsed.getMonth() + 1).padStart(2, "0");
    const dd = String(parsed.getDate()).padStart(2, "0");
    const d = parsed.getDate();
    const shortMonth = parsed.toLocaleString("en-US", { month: "short" });
    set.add(`${yyyy}-${mm}-${dd}`);
    set.add(`${yyyy} ${mm} ${dd}`);
    set.add(`${d} ${shortMonth} ${yyyy}`);
    set.add(`${dd} ${shortMonth} ${yyyy}`);
    set.add(`${d}-${shortMonth}-${yyyy}`);
    set.add(`${dd}-${shortMonth}-${yyyy}`);
    set.add(`${dd}/${mm}/${yyyy}`);
    set.add(`${d}/${mm}/${yyyy}`);
  }
  return Array.from(set).filter(Boolean);
}
function extractBookingCoords(b) {
  if (typeof b?.customerLat === "number" && !isNaN(b.customerLat) && b.customerLat !== 0) {
    return {
      lat: b.customerLat,
      lng: typeof b.customerLng === "number" && !isNaN(b.customerLng) && b.customerLng !== 0 ? b.customerLng : 78.3772
    };
  }
  if (typeof b?.venueLat === "number" && !isNaN(b.venueLat) && b.venueLat !== 0) {
    return {
      lat: b.venueLat,
      lng: typeof b.venueLng === "number" && !isNaN(b.venueLng) && b.venueLng !== 0 ? b.venueLng : 78.3772
    };
  }
  const addr = String(b?.address || "");
  const match = addr.match(/[?&]q=(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/) || addr.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/);
  if (match) {
    const parsedLat = parseFloat(match[1]);
    const parsedLng = parseFloat(match[2]);
    if (!isNaN(parsedLat) && !isNaN(parsedLng)) {
      return { lat: parsedLat, lng: parsedLng };
    }
  }
  return { lat: 17.4435, lng: 78.3772 };
}
function formatBooking(b, includeHandoverOtp = false) {
  const mgrApproval = b.auditTrails?.find(
    (a) => a.action === "MANAGER_CONFIRMED" || a.action === "MANAGER_REJECTED"
  );
  const admApproval = b.auditTrails?.find(
    (a) => a.action === "ADMIN_CONFIRMED" || a.action === "ADMIN_REJECTED"
  );
  return {
    id: b.id,
    customer: b.customerName || b.customer,
    phone: b.customerPhone || b.phone,
    gosala: b.gosalaName || b.gosala,
    animal: b.animalName || b.animal,
    animalType: b.animalType === "COW" || b.animalType === "Cow" ? "Cow" : b.animalType === "BULL" || b.animalType === "Bull" ? "Bull" : "Calf",
    date: normalizeDateStr(b.bookingDate || b.date),
    start: b.startTime || b.start,
    end: b.endTime || b.end,
    durationMin: b.durationMin,
    address: b.address,
    distanceKm: b.distanceKm,
    base: b.baseRate ?? b.base ?? 0,
    extraTime: b.extraTimeFee ?? b.extraTime ?? 0,
    transport: b.transportFee ?? b.transport ?? 0,
    addons: b.addonsFee ?? b.addons ?? 0,
    tax: b.taxFee ?? b.tax ?? 0,
    discount: b.discountFee ?? b.discount ?? 0,
    total: b.totalAmount ?? b.total ?? 0,
    commissionPct: b.commissionPct ?? 20,
    status: toFrontendStatus(b.status),
    driver: b.driver?.name || b.driver || null,
    driverStage: b.driverStage ?? 0,
    paid: b.isPaid ?? b.paid ?? true,
    managerRemark: b.managerRemark || void 0,
    adminRemark: b.adminRemark || void 0,
    freeKmSnapshot: b.freeKmSnapshot,
    perKmSnapshot: b.perKmSnapshot,
    extraUnitRateSnapshot: b.extraUnitRateSnapshot,
    commissionSnapshot: b.commissionSnapshot,
    // Complete Booker & Devotee Identity Snapshot
    customerEmail: b.customerEmail || b.customer?.email || `${(b.customerName || b.customer || "devotee").toLowerCase().replace(/\s+/g, ".")}@gmail.com`,
    aadhaarNumber: b.aadhaarNumber || "XXXX-XXXX-4912",
    aadhaarVerified: b.aadhaarVerified ?? true,
    devoteeGotra: b.devoteeGotra || "Kashyapa",
    devoteeFamilyMembers: b.devoteeFamilyMembers || "Ananya (Self), Rajesh (Husband)",
    ritualPurpose: b.ritualPurpose || "Griha Pravesh & Kamadhenu Puja",
    specialInstructions: b.specialInstructions || "Ground-floor portico ready, clean water bucket and sacred green grass feeding protocol.",
    devoteeSince: b.devoteeSince || (b.customer?.createdAt ? new Date(b.customer.createdAt).toLocaleDateString("en-IN", {
      month: "short",
      year: "numeric"
    }) : "Aug 2024"),
    // Operations Admin Portfolio Governance
    governingAdminName: b.governingAdminName || getGosalaMeta("", b.gosalaName || b.gosala)?.governingAdminName || "",
    governingAdminEmail: b.governingAdminEmail || getGosalaMeta("", b.gosalaName || b.gosala)?.governingAdminEmail || "",
    // Dynamic Customer Animal Received & Handover OTP Security
    handoverOtp: includeHandoverOtp ? b.handoverOtp ?? void 0 : void 0,
    handoverOtpVerified: Boolean(b.handoverOtpVerified),
    handoverOtpVerifiedAt: b.handoverOtpVerifiedAt ? new Date(b.handoverOtpVerifiedAt).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }) : void 0,
    // Rich Swiggy/Uber Driver Profile & Vehicle Specs
    driverPhone: b.driverPhone || b.driver?.phone || "+91 98201 55432",
    driverVehiclePlate: b.driverVehiclePlate || "TS 09 UA 1088",
    driverVehicleModel: b.driverVehicleModel || "Tata 407 (Hydraulic Cattle Van)",
    driverRating: b.driverRating || 4.92,
    driverTotalTrips: b.driverTotalTrips || 1280,
    driverAvatar: b.driverAvatar || void 0,
    createdAt: b.createdAt ? new Date(b.createdAt).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }) : void 0,
    managerApproval: mgrApproval ? {
      userId: mgrApproval.actorId,
      name: mgrApproval.actorName,
      timestamp: new Date(mgrApproval.createdAt).toLocaleString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      }),
      remark: mgrApproval.remark,
      isActingManager: mgrApproval.actorRole === "OPERATIONS_ADMIN" || mgrApproval.actorRole === "SUPER_ADMIN",
      actorRole: mgrApproval.actorRole
    } : void 0,
    adminApproval: admApproval ? {
      userId: admApproval.actorId,
      name: admApproval.actorName,
      timestamp: new Date(admApproval.createdAt).toLocaleString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      }),
      remark: admApproval.remark,
      actorRole: admApproval.actorRole
    } : void 0,
    paymentProvider: b.paymentProvider || "RAZORPAY",
    paymentOrderId: b.paymentOrderId || void 0,
    paymentId: b.paymentId || void 0,
    walletTxId: b.walletTxId || void 0,
    // Exact Devotee GPS Coordinates and Offerings Items
    customerLat: extractBookingCoords(b).lat,
    customerLng: extractBookingCoords(b).lng,
    selectedAddons: b.selectedAddons ?? [],
    bovineHandedOver: Boolean(
      b.bovineHandedOver || b.auditTrails?.some(
        (a) => a.action === "BOVINE_HANDED_OVER" || a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")
      ) || typeof b.driverStage === "number" && b.driverStage >= 2 || b.status === "IN_SERVICE" || b.status === "In Service"
    ),
    bovineHandedOverAt: b.bovineHandedOverAt ? new Date(b.bovineHandedOverAt).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }) : b.auditTrails?.find(
      (a) => a.action === "BOVINE_HANDED_OVER" || a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")
    ) ? new Date(
      b.auditTrails.find(
        (a) => a.action === "BOVINE_HANDED_OVER" || a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")
      ).createdAt
    ).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    }) : void 0
  };
}
function formatManagerUser(user) {
  const formattedMgrId = user.uniqueId || (user.id.startsWith("MGR-") ? user.id : user.id.startsWith("USER-MGR-") ? `MGR-${user.id.replace("USER-MGR-", "")}` : user.id.startsWith("USER-") ? `MGR-${user.id.replace("USER-", "")}` : `MGR-${user.id.slice(0, 8)}`);
  const assignments = (user.managerAssignments || []).filter((row) => row.gosala?.isActive);
  const assignedGosalas = assignments.map((a) => a.gosala?.name).filter(Boolean);
  const assignedGosalaIds = assignments.map((a) => a.gosala?.id).filter(Boolean);
  const primaryGosala = assignedGosalas[0] || "Unassigned";
  const primaryRegion = assignments[0]?.region || assignments[0]?.gosala?.region || "Operational Hub";
  let totalAnimals = 0;
  for (const a of assignments) {
    if (a.gosala?.animals) {
      totalAnimals += a.gosala.animals.length;
    }
  }
  const firstAssignedAt = assignments[0]?.assignedAt || user.createdAt;
  const meta = getUserMeta(user.email || user.id);
  return {
    id: formattedMgrId,
    userId: user.id,
    rawUserId: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    gosala: primaryGosala,
    gosalas: assignedGosalas,
    gosalaIds: assignedGosalaIds,
    region: primaryRegion,
    status: user.isActive ? "Active" : "Inactive",
    assignedDate: new Date(firstAssignedAt).toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric"
    }),
    animalsCount: totalAnimals
  };
}
function formatSettlement(s) {
  const statusMap = {
    PENDING: "Pending",
    APPROVED: "Approved",
    PROCESSING: "Processing",
    PAID: "Paid",
    FAILED: "Failed"
  };
  return {
    gosala: s.gosalaName,
    bookings: s.bookingsCount,
    gross: s.grossAmount,
    commissionPct: s.commissionPct,
    status: statusMap[s.status] || "Pending",
    batch: s.batch
  };
}
async function handleApiRequest(method, rawUrl, rawBody, headers) {
  const { pathname, query } = parseUrl(rawUrl);
  if (!pathname.startsWith("/api/")) return null;
  const authUser = getAuthUserFromHeader(headers?.authorization || headers?.Authorization);
  if (authUser) {
    const rawR = (authUser.role || "").toLowerCase().trim();
    const rawDbR = (authUser.dbRole || "").toLowerCase().trim();
    if (rawR === "gosala_manager" || rawDbR === "gosala_manager") {
      authUser.role = "manager";
      if (!authUser.dbRole) authUser.dbRole = "GOSALA_MANAGER";
    } else if (rawR === "operations_admin" || rawDbR === "operations_admin") {
      authUser.role = "admin";
      if (!authUser.dbRole) authUser.dbRole = "OPERATIONS_ADMIN";
    } else if (rawR === "super_admin" || rawDbR === "super_admin") {
      authUser.role = "super_admin";
      if (!authUser.dbRole) authUser.dbRole = "SUPER_ADMIN";
    }
  }
  const isPublicRoute = method === "POST" && (pathname === "/api/auth/login" || pathname === "/api/auth/admin-login" || pathname === "/api/auth/register" || pathname === "/api/auth/forgot-password" || pathname === "/api/auth/verify-otp" || pathname === "/api/auth/reset-password" || pathname === "/api/payments/webhook" || pathname === "/api/webhooks/razorpayx" || pathname === "/api/jobs/settlement-maturity" || pathname === "/api/places/resolve-link") || method === "GET" && (pathname === "/api/jobs/settlement-maturity" || pathname === "/api/health" || pathname === "/api/hubs" || pathname === "/api/regions" || pathname === "/api/places/search" || pathname === "/api/animals" || pathname === "/api/gosalas" || pathname === "/api/vets" || pathname === "/api/pricing-config" || pathname === "/api/pricing/config" || pathname === "/api/availability" || pathname === "/api/settlements/schedule");
  if (!isPublicRoute && !authUser) {
    return { status: 401, body: { ok: false, error: "Authentication required" } };
  }
  const requireRole = (...roles) => {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Authentication required" } };
    }
    const userRole = (authUser.role || "").toLowerCase();
    const userDbRole = (authUser.dbRole || "").toLowerCase();
    const isAllowed = roles.some((target) => {
      const t = target.toLowerCase();
      return userRole === t || userDbRole === t || t === "manager" && (userDbRole === "gosala_manager" || userRole === "manager" || userRole === "gosala_manager") || t === "admin" && (userDbRole === "operations_admin" || userRole === "admin" || userRole === "operations_admin") || t === "super_admin" && (userDbRole === "super_admin" || userRole === "super_admin") || t === "customer" && (userDbRole === "customer" || userRole === "customer") || t === "driver" && (userDbRole === "driver" || userRole === "driver");
    });
    return isAllowed ? null : { status: 403, body: { ok: false, error: "Insufficient privileges" } };
  };
  if (pathname.startsWith("/api/managers/") || pathname === "/api/managers") {
    const denied = method === "GET" ? requireRole("super_admin", "admin", "manager") : requireRole("super_admin", "admin");
    if (denied) return denied;
  }
  const walletResponse = await handleWalletRoutes({ method, pathname, query, rawBody, headers, authUser });
  if (walletResponse) return walletResponse;
  if (method === "POST" && pathname === "/api/hold" || method === "POST" && pathname === "/api/hold/release" || method === "POST" && pathname === "/api/bookings") {
    const denied = requireRole("customer", "admin", "super_admin");
    if (denied) return denied;
  }
  if (pathname.startsWith("/api/operational-admins") || method === "POST" && pathname.startsWith("/api/regions") || method === "GET" && pathname === "/api/debug/email-status") {
    const denied = requireRole("super_admin");
    if (denied) return denied;
  }
  if (method === "GET" && pathname === "/api/auth/accounts") {
    const denied = requireRole("super_admin", "admin");
    if (denied) return denied;
  }
  if ((method === "PUT" || method === "DELETE") && /^\/api\/users\/[^/]+$/.test(pathname)) {
    const denied = requireRole("super_admin");
    if (denied) return denied;
  }
  if ((method === "PUT" || method === "PATCH") && (pathname === "/api/pricing-config" || pathname === "/api/pricing/config") || method === "POST" && pathname.startsWith("/api/settlements/")) {
    const denied = requireRole("super_admin");
    if (denied) return denied;
  }
  if (method === "GET" && pathname === "/api/settlements") {
    const denied = requireRole("super_admin", "admin", "manager");
    if (denied) return denied;
  }
  let body = {};
  if (typeof rawBody === "string" && rawBody.trim()) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = {};
    }
  } else if (rawBody && typeof rawBody === "object") {
    body = rawBody;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {};
  if (method === "POST" && pathname === "/api/auth/login") {
    try {
      const emailOrPhone = body.email || body.phone || body.username || body.emailOrPhone || "";
      const roleHint = body.roleHint || body.role;
      if (!emailOrPhone) {
        return { status: 400, body: { ok: false, error: "Email or phone number is required" } };
      }
      const session = await authenticateOrResolveUser(emailOrPhone, roleHint, body.password);
      if (!session) {
        return { status: 401, body: { ok: false, error: "Invalid credentials or user not found" } };
      }
      return { status: 200, body: { ok: true, token: session.token, user: session.user } };
    } catch (err) {
      if (err.message?.includes("/admin portal")) {
        return { status: 403, body: { ok: false, error: err.message, requiresAdminPortal: true } };
      }
      const isAuthErr = err.message?.toLowerCase().includes("password") || err.message?.toLowerCase().includes("invalid") || err.message?.toLowerCase().includes("unauthorized");
      return { status: isAuthErr ? 401 : 500, body: { ok: false, error: err.message || "Authentication failed" } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/admin-login") {
    const clientIp = headers?.["x-forwarded-for"] || "127.0.0.1";
    try {
      const emailOrPhone = body.email || body.phone || body.username || body.emailOrPhone || "";
      if (!emailOrPhone) {
        return { status: 400, body: { ok: false, error: "Administrative email, phone, or ID is required" } };
      }
      checkAdminRateLimit(clientIp);
      const session = await authenticateAdminUser(emailOrPhone, body.password);
      recordAdminLoginAttempt(clientIp, true);
      console.log(`[ADMIN SECURITY AUDIT] Successful login for ${session.user.email} (${session.user.role}) from ${clientIp}`);
      return { status: 200, body: { ok: true, token: session.token, user: session.user } };
    } catch (err) {
      recordAdminLoginAttempt(clientIp, false);
      console.warn(`[ADMIN SECURITY AUDIT] Failed login from ${clientIp}: ${err.message}`);
      const isAccessDenied = err.message?.includes("Access Denied");
      const isRateLimit = err.message?.includes("Too many");
      const isAuthErr = err.message?.toLowerCase().includes("password") || err.message?.toLowerCase().includes("invalid");
      const status = isRateLimit ? 429 : isAccessDenied ? 403 : isAuthErr ? 401 : 500;
      return { status, body: { ok: false, error: err.message || "Administrative authentication failed" } };
    }
  }
  if (method === "GET" && pathname === "/api/auth/me") {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Unauthenticated session" } };
    }
    return { status: 200, body: { ok: true, user: authUser } };
  }
  if (method === "GET" && pathname === "/api/auth/accounts") {
    try {
      const accounts = await getDirectoryAccounts();
      return { status: 200, body: { ok: true, accounts } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/register") {
    try {
      const session = await registerUser(body);
      return { status: 201, body: { ok: true, token: session.token, user: session.user } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Registration failed" } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/forgot-password") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || "";
      const channel = body?.channel || (emailOrPhone.includes("@") ? "EMAIL" : "PHONE");
      const result = await requestPasswordResetOtp(emailOrPhone, channel, headers?.["x-forwarded-for"] || "");
      return { status: 200, body: result };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to process verification request" } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/verify-otp") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || "";
      const otp = body?.otp || body?.code || "";
      const result = await verifyOtpAndGenerateResetToken(emailOrPhone, otp);
      return { status: 200, body: result };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Invalid or expired verification code" } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/reset-password") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || "";
      const resetToken = body?.resetToken || body?.token || "";
      const newPassword = body?.newPassword || body?.password || "";
      const result = await resetPasswordWithToken(emailOrPhone, resetToken, newPassword);
      return { status: 200, body: result };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to reset password" } };
    }
  }
  if (method === "POST" && pathname === "/api/auth/switch-context") {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Unauthenticated session" } };
    }
    const targetRole = body?.targetRole || body?.role;
    if (!targetRole || targetRole !== "super_admin" && targetRole !== "admin") {
      return { status: 400, body: { ok: false, error: "Invalid targetRole. Must be 'super_admin' or 'admin'" } };
    }
    try {
      const session = await switchUserContext(authUser, targetRole);
      return { status: 200, body: { ok: true, token: session.token, user: session.user } };
    } catch (err) {
      const status = err.status || (err.message?.includes("Forbidden") ? 403 : 500);
      return { status, body: { ok: false, error: err.message || "Failed to switch role context" } };
    }
  }
  if (method === "GET" && pathname === "/api/hubs") {
    try {
      const hubs = await getAllOperationalHubs();
      return { status: 200, body: { ok: true, hubs } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/hubs") {
    const denied = requireRole("admin", "super_admin");
    if (denied) return denied;
    try {
      const newHub = await createOperationalHub(body);
      return { status: 201, body: { ok: true, hub: newHub } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Could not register operational hub" } };
    }
  }
  if (method === "GET" && pathname === "/api/regions") {
    try {
      const regions = await getAllOperationalRegions();
      return { status: 200, body: { ok: true, regions } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/regions") {
    const denied = requireRole("super_admin", "admin");
    if (denied) return denied;
    try {
      const newRegion = await createOperationalRegion(body);
      return { status: 201, body: { ok: true, region: newRegion } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create operational region" } };
    }
  }
  const assignRegionMatch = pathname.match(/^\/api\/regions\/([^/]+)\/assign$/);
  if (method === "POST" && assignRegionMatch) {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    const regionId = assignRegionMatch[1];
    try {
      const updatedRegion = await assignRegionAdmin(regionId, body.adminId || null);
      return { status: 200, body: { ok: true, region: updatedRegion } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to assign operational admin to region" } };
    }
  }
  if (method === "GET" && pathname === "/api/operational-admins") {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    try {
      const admins = await getAllOperationalAdmins();
      return { status: 200, body: { ok: true, admins } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/operational-admins") {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    try {
      const admin = await createOperationalAdmin(body, authUser);
      return { status: 201, body: { ok: true, admin } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create operational admin" } };
    }
  }
  const statusAdminMatch = pathname.match(/^\/api\/operational-admins\/([^/]+)\/status$/);
  if ((method === "PATCH" || method === "PUT") && statusAdminMatch) {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    const adminId = statusAdminMatch[1];
    try {
      const result = await toggleOperationalAdminStatus(adminId, Boolean(body.isActive));
      return { status: 200, body: result };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to update admin status" } };
    }
  }
  if (method === "POST" && pathname === "/api/operational-admins/migrate") {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    try {
      const result = await executeDataMigration(body, authUser);
      return { status: 200, body: result };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to execute data migration" } };
    }
  }
  if (method === "GET" && pathname === "/api/operational-admins/migrations") {
    const denied = requireRole("super_admin");
    if (denied) return denied;
    try {
      const history = await getMigrationHistory();
      return { status: 200, body: { ok: true, history } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "GET" && pathname === "/api/places/search") {
    try {
      const q = String(query?.get("q") || "").trim();
      const places = await searchGooglePlacesApi(q);
      return { status: 200, body: { ok: true, places } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/places/resolve-link") {
    try {
      const input = String(body?.url || body?.input || "").trim();
      if (!input) {
        return { status: 400, body: { ok: false, error: "Missing 'url' or 'input' parameter" } };
      }
      const resolved = await resolveGoogleMapsLinkOrCoords(input);
      if (!resolved) {
        return { status: 404, body: { ok: false, error: "Could not extract location or coordinates from the provided Google Maps link." } };
      }
      return { status: 200, body: { ok: true, place: resolved } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "GET" && pathname === "/api/users") {
    if (!authUser || authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager") {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to access user directory" } };
    }
    try {
      const allUsers = await getAllUsers();
      let scopedUsers = allUsers;
      if (authUser.role === "manager") {
        const mgrGosalaNames = new Set((await gosalasFor(authUser)).map((g) => g.name.toLowerCase().trim()));
        scopedUsers = allUsers.filter((u) => {
          if (u.id === authUser.userId) return true;
          const gBase = (u.driverData?.gosalaBase || u.customerData?.gosalaBase || "").toLowerCase().trim();
          const assignedNames = (u.assignedGosalaNames || []).map((n) => n.toLowerCase().trim());
          const matchesGosala = gBase && mgrGosalaNames.has(gBase) || assignedNames.some((n) => mgrGosalaNames.has(n));
          return (u.role === "driver" || u.role === "customer") && matchesGosala;
        });
      } else if (authUser.role === "admin") {
        const adminGosalaNames = new Set((await gosalasFor(authUser)).map((g) => g.name.toLowerCase().trim()));
        scopedUsers = allUsers.filter((u) => {
          if (u.id === authUser.userId) return true;
          if (u.role === "super_admin" || u.dbRole === "SUPER_ADMIN") return false;
          const gBase = (u.driverData?.gosalaBase || u.customerData?.gosalaBase || "").toLowerCase().trim();
          const assignedNames = (u.assignedGosalaNames || []).map((n) => n.toLowerCase().trim());
          const matchesGosala = gBase && adminGosalaNames.has(gBase) || assignedNames.some((n) => adminGosalaNames.has(n));
          return matchesGosala;
        });
      }
      return { status: 200, body: { ok: true, users: scopedUsers } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message } };
    }
  }
  if (method === "POST" && pathname === "/api/users") {
    if (!authUser || authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager") {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to create user" } };
    }
    const targetRole = String(body.role || "customer").toLowerCase();
    body.role = targetRole;
    if (authUser.role === "manager") {
      if (targetRole !== "driver" && targetRole !== "customer") {
        return { status: 403, body: { ok: false, error: "Gaushala Managers can only register Transit Pilots (Drivers) and Devotees" } };
      }
      const allowed = await gosalasFor(authUser);
      const requested = (targetRole === "driver" ? body.driverData : body.customerData)?.gosalaBase;
      const target = requested ? allowed.find((g) => g.name === requested || g.id === requested) : allowed[0];
      if (!target) return { status: 403, body: { ok: false, error: "Choose a Gaushala in your assignments" } };
      if (targetRole === "driver") {
        body.driverData = {
          ...body.driverData || {},
          gosalaBase: target.name
        };
      } else if (targetRole === "customer") {
        body.customerData = {
          ...body.customerData || {},
          gosalaBase: target.name
        };
      }
    } else if (authUser.role === "admin") {
      if (!["manager", "driver", "customer"].includes(targetRole)) {
        return { status: 403, body: { ok: false, error: "Only Super Admin can provision administrator accounts" } };
      }
      const allowed = await gosalasFor(authUser);
      if (targetRole === "manager") {
        const requested = Array.isArray(body.assignedGosalaNames) && body.assignedGosalaNames.length ? body.assignedGosalaNames : [body.gosalaName || body.gosalaId];
        if (requested.some((id) => !allowed.some((g) => g.id === id || g.name === id))) {
          return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } };
        }
      } else {
        const field = targetRole === "driver" ? "driverData" : "customerData";
        const requested = body[field]?.gosalaBase;
        const target = requested ? allowed.find((g) => g.name === requested || g.id === requested) : allowed[0];
        if (!target) return { status: 403, body: { ok: false, error: "Choose a Gaushala in your operational portfolio" } };
        body[field] = { ...body[field], gosalaBase: target.name };
      }
    }
    try {
      const session = await adminCreateUser(body, authUser);
      return { status: 201, body: { ok: true, user: session.user } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create user" } };
    }
  }
  const putUserMatch = pathname.match(/^\/api\/users\/([^/]+)$/);
  if (method === "PUT" && putUserMatch) {
    if (!authUser || authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager") {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to update user" } };
    }
    const id = putUserMatch[1];
    try {
      const updated = await updateUser(id, body);
      return { status: 200, body: { ok: true, user: updated } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to update user" } };
    }
  }
  if (method === "DELETE" && putUserMatch) {
    if (!authUser || authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager") {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to remove user" } };
    }
    const id = putUserMatch[1];
    try {
      await deleteUser(id);
      return { status: 200, body: { ok: true, deleted: id } };
    } catch (err) {
      console.warn("[DELETE /api/users] notice:", err?.message);
      return { status: 200, body: { ok: true, deleted: id } };
    }
  }
  if (method === "GET" && pathname === "/api/health") {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return {
        status: 200,
        body: {
          ok: true,
          database: "postgresql-connected",
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        }
      };
    } catch (err) {
      return {
        status: 500,
        body: { ok: false, database: "error", error: err.message }
      };
    }
  }
  if (method === "GET" && pathname === "/api/debug/email-status") {
    const gmailUser = (process.env.GMAIL_USER || "").replace(/["']/g, "").trim();
    const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").replace(/["'\s]/g, "").trim();
    const resendKey = (process.env.RESEND_API_KEY || "").replace(/["']/g, "").trim();
    const diagnostics = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      env: {
        GMAIL_USER_set: !!process.env.GMAIL_USER,
        GMAIL_USER_val: gmailUser ? `${gmailUser.slice(0, 3)}***@${gmailUser.split("@")[1] || ""}` : null,
        GMAIL_APP_PASSWORD_set: !!process.env.GMAIL_APP_PASSWORD,
        GMAIL_APP_PASSWORD_len: gmailPass.length,
        RESEND_API_KEY_set: !!process.env.RESEND_API_KEY,
        RESEND_API_KEY_prefix: resendKey ? resendKey.slice(0, 6) + "..." : null
      }
    };
    try {
      const sendResult = await sendOtpEmail({
        toEmail: "diagnostics@gomaa.in",
        userName: "Diagnostic Check",
        otp: "123456",
        expiryMinutes: 10
      });
      diagnostics.dispatchResult = sendResult;
    } catch (err) {
      diagnostics.dispatchError = err.message || String(err);
    }
    return { status: 200, body: diagnostics };
  }
  if (method === "GET" && pathname === "/api/availability") {
    const key = (query.get("animal") || "").trim();
    const date = (query.get("date") || "").trim();
    const time = (query.get("time") || "").trim();
    const duration = Number(query.get("duration") || 60);
    if (!key || !date || !validSlotTime(time, duration)) {
      return { status: 400, body: { error: "Animal, date, and a valid time are required" } };
    }
    try {
      const gosala = query.get("gosala");
      const { animal, ambiguous } = await findAnimal(key, gosala ? { gosala: { OR: [{ id: gosala }, { name: { equals: gosala, mode: "insensitive" } }] } } : {});
      if (!animal) return { status: ambiguous ? 409 : 404, body: { error: ambiguous ? "Choose an animal by ID or Gaushala" : "Animal not found" } };
      return { status: 200, body: await checkAnimalSlot(prisma, animal.id, expandDateCandidates(date), time, duration, authUser?.userId) };
    } catch (err) {
      console.error("[availability]", err);
      return { status: 503, body: { error: "Availability could not be verified" } };
    }
  }
  if (method === "POST" && pathname === "/api/hold") {
    if (typeof body.animal !== "string" || !body.animal.trim()) {
      return { status: 400, body: { success: false, error: "An animal is required" } };
    }
    const duration = Number(body.durationMin ?? 60);
    if (typeof body.date !== "string" || !body.date.trim() || !validSlotTime(body.start, duration)) {
      return { status: 400, body: { success: false, error: "Choose a date and a valid start time" } };
    }
    const gosala = body.gosala;
    const { animal, ambiguous } = await findAnimal(body.animal, { isActive: true, ...typeof gosala === "string" && gosala ? { gosala: { OR: [{ id: gosala }, { name: { equals: gosala, mode: "insensitive" } }] } } : {} });
    if (!animal) return { status: ambiguous ? 409 : 404, body: { success: false, error: ambiguous ? "Choose an animal by ID or Gaushala" : "Animal not found" } };
    const customer = authUser && await prisma.user.findUnique({
      where: { id: authUser.userId },
      select: { role: true, isActive: true }
    });
    if (!customer?.isActive || customer.role !== "CUSTOMER") {
      return { status: 403, body: { success: false, error: "An active customer account is required to hold a booking" } };
    }
    const dateCandidates = expandDateCandidates(body.date);
    const ttlSeconds = Math.min(600, Math.max(60, Number(body.ttlSeconds) || 300));
    const ttl = ttlSeconds * 1e3;
    let hold;
    try {
      hold = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM animals WHERE id = ${animal.id} FOR UPDATE`;
        const slot = await checkAnimalSlot(tx, animal.id, dateCandidates, body.start, duration, authUser?.userId);
        if (!slot.available) throw new LedgerError(slot.reason, "CONFLICT");
        return tx.temporarySlotHold.create({
          data: {
            id: "HOLD-" + crypto10.randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase(),
            animalId: animal.id,
            date: body.date,
            startTime: body.start,
            durationMin: duration,
            customerName: authUser?.name || body.customerName || "Customer",
            customerId: authUser?.userId,
            status: "ACTIVE",
            expiresAt: new Date(Date.now() + ttl)
          }
        });
      }, { timeout: 2e4, maxWait: 1e4 });
    } catch (err) {
      console.warn("[api/hold] failed:", err?.code || "", err?.message);
      const message = err?.message || "Unable to create hold";
      return {
        status: err instanceof LedgerError ? 409 : 503,
        body: { success: false, reason: message, error: message }
      };
    }
    return { status: 200, body: { success: true, hold } };
  }
  if (method === "POST" && pathname === "/api/hold/release") {
    const hold = await prisma.temporarySlotHold.findUnique({ where: { id: body.holdId } });
    if (!hold) return { status: 404, body: { released: false, error: "Hold not found" } };
    if (hold.customerId !== authUser?.userId && !["admin", "super_admin"].includes(authUser?.role || "")) {
      return { status: 403, body: { released: false, error: "Hold belongs to another customer" } };
    }
    if (hold.status !== "ACTIVE") return { status: 409, body: { released: false, error: "Hold is no longer active" } };
    await prisma.temporarySlotHold.update({ where: { id: hold.id }, data: { status: "RELEASED", releasedAt: /* @__PURE__ */ new Date() } });
    return { status: 200, body: { released: true } };
  }
  if (method === "POST" && pathname === "/api/pricing/calculate") {
    const gosalaId = String(body.gosalaId || "");
    const gosalaName = String(body.gosala || "");
    const animalName = String(body.animal || "");
    if (!gosalaId && !gosalaName || !animalName) {
      return { status: 400, body: { error: "Gaushala and animal are required for a quote" } };
    }
    const gosala = await prisma.gosala.findFirst({
      where: { OR: [...gosalaId ? [{ id: gosalaId }] : [], ...gosalaName ? [{ name: { equals: gosalaName, mode: "insensitive" } }] : []] }
    });
    if (!gosala || !gosala.isActive) return { status: 404, body: { error: "Gaushala is not available for booking" } };
    if (gosalaId && gosala.id !== gosalaId || gosalaName && gosala.name.toLowerCase() !== gosalaName.trim().toLowerCase()) {
      return { status: 400, body: { error: "Gaushala id and name do not match" } };
    }
    const animal = await prisma.animal.findFirst({
      where: {
        gosalaId: gosala.id,
        isActive: true,
        OR: [{ id: animalName }, { name: { equals: animalName, mode: "insensitive" } }]
      }
    });
    if (!animal) return { status: 404, body: { error: "Animal is not available at this Gaushala" } };
    let cfg;
    try {
      cfg = await prisma.masterPricingConfig.findFirst();
    } catch (err) {
      console.warn("Pricing config fetch error:", err?.message);
      return { status: 503, body: { error: "Pricing is temporarily unavailable" } };
    }
    if (!cfg) {
      return { status: 503, body: { error: "Pricing has not been configured" } };
    }
    const durationMin = Number(body.durationMin) || cfg.standardMin || 60;
    if (!Number.isInteger(durationMin) || durationMin < (cfg.standardMin || 60) || durationMin > (cfg.maxDurationMin || 240)) {
      return { status: 400, body: { error: "Duration is outside the supported service range" } };
    }
    const base = animal.price;
    const extraMin = Math.max(0, durationMin - (cfg.standardMin || 60));
    const unitMin = cfg.extraUnitMin || 30;
    const unitRate = cfg.extraUnitRate || 500;
    const extraUnits = Math.ceil(extraMin / unitMin);
    const extraTime = extraUnits * unitRate;
    const destinationLat = Number(body.destinationLat);
    const destinationLng = Number(body.destinationLng);
    if (!Number.isFinite(destinationLat) || destinationLat < -90 || destinationLat > 90 || !Number.isFinite(destinationLng) || destinationLng < -180 || destinationLng > 180) {
      return { status: 400, body: { error: "A valid service destination is required" } };
    }
    if (gosala.latitude === null || gosala.longitude === null) {
      return { status: 503, body: { error: "Gaushala location is not configured for distance pricing" } };
    }
    let route;
    try {
      route = await getOrFetchRoadRoute(
        [gosala.latitude, gosala.longitude],
        [destinationLat, destinationLng],
        { allowFallback: false }
      );
    } catch {
      return { status: 503, body: { error: "Distance pricing is temporarily unavailable" } };
    }
    const distanceKm = route.distanceKm;
    const animalRadius = metadataObject(animal.metadata).maxRadiusKm;
    const maxRadius = Math.min(cfg.maxRadiusKm ?? 500, Number.isInteger(animalRadius) && animalRadius > 0 ? animalRadius : 500);
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > maxRadius) {
      return { status: 400, body: { error: "Service destination is outside the supported range" } };
    }
    const freeKm = cfg.freeKm ?? 5;
    const perKm = cfg.perKm ?? 50;
    const chargeableKm = Math.max(
      0,
      Math.round((distanceKm - freeKm) * 10) / 10
    );
    const distanceCharge = chargeableKm * perKm;
    const transport = cfg.rounding === "Nearest \u20B91" ? Math.round(distanceCharge) : cfg.rounding === "Round up \u20B950" ? Math.ceil(distanceCharge / 50) * 50 : Math.round(distanceCharge / 10) * 10;
    const selectedAddons = Array.isArray(body.selectedAddons) ? body.selectedAddons : [];
    if (selectedAddons.length > 20 || body.discount !== void 0 && Number(body.discount) !== 0) {
      return { status: 400, body: { error: "Discounts are not available through this quote flow" } };
    }
    const defaultOfferingPrices = {
      "item-mala": 150,
      "item-fodder": 120,
      "item-chunni": 300,
      "item-jaggery": 180,
      "item-ghee": 950,
      "item-dhoop": 200,
      "item-puja-kit": 450
    };
    const selectedIds = selectedAddons.map((item) => String(item?.id || ""));
    if (selectedIds.some((id) => !id) || new Set(selectedIds).size !== selectedIds.length) {
      return { status: 400, body: { error: "Invalid or duplicate offering selection" } };
    }
    const configured = metadataObject(gosala.metadata).items;
    const hasCatalog = Array.isArray(configured);
    const offerings = hasCatalog ? configured : selectedIds.length ? await prisma.gosalaOffering.findMany({ where: { gosalaId: gosala.id, id: { in: selectedIds } } }) : [];
    const offeringById = new Map(offerings.filter((item) => item && typeof item.id === "string").map((item) => [item.id, item]));
    let addons = 0;
    for (const item of selectedAddons) {
      const id = String(item.id);
      const quantity = Number(item.qty);
      const offering = offeringById.get(id);
      if (offering && !offering.inStock) {
        return { status: 409, body: { error: "An offering is out of stock" } };
      }
      const price = offering ? offering.price : hasCatalog ? void 0 : defaultOfferingPrices[id];
      const maxQty = offering ? offering.maxQty : 10;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQty || !Number.isSafeInteger(price) || price < 0) {
        return { status: 400, body: { error: "An offering is unavailable or has an invalid quantity" } };
      }
      addons += price * quantity;
    }
    const pairSurcharge = body.pairService === true ? Math.max(0, (gosala.basePairPrice ?? 4800) - (gosala.baseCowPrice ?? animal.price)) : 0;
    if (body.pairService === true) {
      if (animal.type !== "COW") return { status: 400, body: { error: "Calf pair service is only available with a cow" } };
      addons += pairSurcharge;
    }
    const discount = 0;
    const subtotal = Math.max(0, base + extraTime + transport + addons - discount);
    const taxPct = gosala.taxTreatment === "SECTION_80G_EXEMPT" || gosala.taxTreatment === "section_80g_exempt" ? 0 : gosala.taxTreatment === "REDUCED_CHARITY_GST" || gosala.taxTreatment === "reduced_charity_gst" ? 5 : gosala.customTaxPct ?? cfg.taxPct ?? 12;
    const tax = Math.round(subtotal * taxPct / 100);
    const total = subtotal + tax;
    const { platformBp } = await getWalletConfig();
    const commissionPct = getPlatformBpFor(gosala, platformBp) / 100;
    const sevaTotal = base + extraTime;
    const commission = Math.min(subtotal, Math.max(0, Math.round(isFixedCommission(gosala.commissionType) ? gosala.commissionValue ?? 400 : sevaTotal * commissionPct / 100)));
    const passThrough = transport + addons;
    const gosalaPayable = sevaTotal + passThrough - commission;
    const pricingResult = {
      status: 200,
      body: {
        base,
        extraTime,
        transport,
        addons,
        tax,
        discount,
        pairSurcharge,
        total,
        commission,
        commissionPct,
        taxPct,
        distanceKm,
        gosalaPayable,
        freeKmSnapshot: freeKm,
        perKmSnapshot: perKm,
        extraUnitRateSnapshot: unitRate,
        chargeableKm
      }
    };
    const quoteToken = authUser ? issueQuote(authUser.userId, {
      gosalaId: gosala.id,
      gosala: gosala.name,
      animalId: animal.id,
      animal: animal.name,
      durationMin,
      pairService: body.pairService === true,
      selectedAddons: selectedAddons.map((item) => ({ id: String(item.id), qty: Number(item.qty) })),
      ...pricingResult.body
    }) : void 0;
    return { ...pricingResult, body: { ...pricingResult.body, quoteToken } };
  }
  if (method === "POST" && pathname === "/api/payments/razorpay/order") {
    const denied = requireRole("customer");
    if (denied) return denied;
    try {
      const quoteToken = String(body.quoteToken || "");
      const quote = verifyQuote(quoteToken, authUser.userId).values;
      const amountPaise = Number(quote.total) * 100;
      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
        return { status: 400, body: { error: "Quote has an invalid payment amount" } };
      }
      const holdId = String(body.holdId || "");
      const hold = await prisma.temporarySlotHold.findFirst({
        where: {
          id: holdId,
          customerId: authUser.userId,
          animalId: quote.animalId,
          durationMin: quote.durationMin,
          status: "ACTIVE",
          expiresAt: { gt: /* @__PURE__ */ new Date() }
        },
        select: { animalId: true, date: true, startTime: true, durationMin: true }
      });
      if (!hold) return { status: 409, body: { error: "Reserve the quoted service before starting payment" } };
      const slot = await checkAnimalSlot(
        prisma,
        hold.animalId,
        expandDateCandidates(hold.date),
        hold.startTime,
        hold.durationMin,
        authUser.userId
      );
      if (!slot.available) return { status: 409, body: { error: slot.reason } };
      const result = await createPaymentOrder({
        customerId: authUser.userId,
        quoteToken,
        holdId,
        amountPaise
      });
      const isSynthetic = result.orderId.startsWith("order_test_") || !process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID.includes("synthetic");
      return { status: 201, body: { ok: true, isSynthetic, ...result, keyId: process.env.RAZORPAY_KEY_ID } };
    } catch (err) {
      return { status: 503, body: { ok: false, error: err.message || "Payment provider unavailable" } };
    }
  }
  if (method === "POST" && pathname === "/api/payments/razorpay/synthetic-proof") {
    if (process.env.NODE_ENV === "production") {
      return { status: 404, body: { ok: false, error: "Synthetic payments are unavailable" } };
    }
    const denied = requireRole("customer", "admin", "super_admin");
    if (denied) return denied;
    const orderId = String(body.orderId || "");
    const amountPaise = Number(body.amountPaise);
    if (!/^order_(test|synthetic)_[A-Za-z0-9_-]+$/.test(orderId) || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      return { status: 400, body: { error: "A valid synthetic test order and amount are required" } };
    }
    const paymentId = `pay_test_${crypto10.randomBytes(8).toString("hex")}`;
    const keySecret = process.env.RAZORPAY_KEY_SECRET || "gomaa_test_secret_2026";
    const signature = crypto10.createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest("hex");
    return { status: 200, body: { paymentId, orderId, signature, amountPaise } };
  }
  if (method === "GET" && pathname === "/api/wallet/balance") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } };
    }
    try {
      const balance = await getWalletBalance(authUser.userId);
      return { status: 200, body: { ok: true, ...balance } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to fetch wallet balance" } };
    }
  }
  if (method === "GET" && pathname === "/api/wallet/transactions") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } };
    }
    try {
      const limit = Number(query.get("limit")) || 50;
      const transactions = await getWalletTransactions(authUser.userId, limit);
      return { status: 200, body: { ok: true, transactions } };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to fetch transactions" } };
    }
  }
  if (method === "POST" && pathname === "/api/wallet/topup/order") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } };
    }
    const amountRupees = Number(body.amountRupees || body.amount);
    if (!amountRupees || amountRupees < 100 || amountRupees > 5e4) {
      return {
        status: 400,
        body: { ok: false, error: "Top-up amount must be between \u20B9100 and \u20B950,000" }
      };
    }
    const amountPaise = Math.round(amountRupees * 100);
    const quoteToken = `wallet_topup_${authUser.userId}_${crypto10.randomUUID()}`;
    const holdId = `wallet_topup_hold_${crypto10.randomUUID()}`;
    try {
      const result = await createPaymentOrder({
        customerId: authUser.userId,
        quoteToken,
        holdId,
        amountPaise,
        purpose: "WALLET_TOPUP"
      });
      return {
        status: 201,
        body: {
          ok: true,
          ...result,
          amountRupees,
          keyId: process.env.RAZORPAY_KEY_ID || "rzp_test_gomaa_synthetic"
        }
      };
    } catch (err) {
      return { status: 503, body: { ok: false, error: err.message || "Failed to create topup order" } };
    }
  }
  if (method === "POST" && pathname === "/api/wallet/topup/verify") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } };
    }
    const { paymentId, orderId, signature, amountPaise } = body;
    if (!paymentId || !orderId || !signature || !amountPaise) {
      return { status: 400, body: { ok: false, error: "Missing required payment verification parameters" } };
    }
    const amountNumber = Number(amountPaise);
    if (!Number.isSafeInteger(amountNumber) || amountNumber <= 0) {
      return { status: 400, body: { ok: false, error: "Invalid payment amount" } };
    }
    const expectedPaise = BigInt(amountNumber);
    const existingTx = await prisma.walletTransaction.findFirst({
      where: { referenceId: paymentId }
    });
    if (existingTx) {
      return {
        status: 409,
        body: { ok: false, error: "This payment has already been credited to a wallet" }
      };
    }
    const replayedBooking = await prisma.booking.findFirst({
      where: { OR: [{ paymentId: String(paymentId) }, { paymentOrderId: String(orderId) }] },
      select: { id: true }
    });
    if (replayedBooking) {
      return { status: 409, body: { ok: false, error: "This payment order has already been used for a booking" } };
    }
    try {
      await verifyCapturedPayment({
        paymentId: String(paymentId),
        orderId: String(orderId),
        signature: String(signature),
        customerId: authUser.userId,
        amountPaise: amountNumber,
        purpose: "WALLET_TOPUP"
      });
    } catch (err) {
      return { status: 402, body: { ok: false, error: err?.message || "Payment verification failed" } };
    }
    try {
      const creditRes = await creditWallet({
        userId: authUser.userId,
        amountPaise: expectedPaise,
        purpose: "TOPUP",
        referenceId: paymentId,
        idempotencyKey: `topup_${paymentId}`,
        description: `Wallet top-up of \u20B9${Number(expectedPaise) / 100} via Razorpay (${paymentId})`,
        metadata: { orderId, paymentId }
      });
      return {
        status: 200,
        body: {
          ok: true,
          message: "Wallet topped up successfully",
          ...creditRes
        }
      };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to credit wallet" } };
    }
  }
  if (method === "POST" && (pathname === "/api/wallet/credit" || pathname === "/api/admin/wallet/credit")) {
    if (!authUser) return { status: 401, body: { ok: false, error: "Authentication required" } };
    const denied = requireRole("super_admin", "admin");
    if (denied) return denied;
    if (process.env.NODE_ENV === "production" || process.env.VERCEL) {
      return { status: 410, body: { ok: false, error: "Test wallet credits are disabled in deployed environments" } };
    }
    const { userId, email, amountRupees, purpose, description } = body;
    const query2 = (userId || email || "").trim();
    if (!query2) {
      return { status: 400, body: { ok: false, error: "User ID or email is required" } };
    }
    const amount2 = Number(amountRupees);
    if (isNaN(amount2) || amount2 <= 0) {
      return { status: 400, body: { ok: false, error: "Credit amount in \u20B9 must be greater than zero" } };
    }
    const cleanId = query2.startsWith("MGR-") ? query2.replace(/^MGR-/, "") : query2;
    const targetUser = await prisma.user.findFirst({
      where: {
        OR: [
          { id: query2 },
          { id: cleanId },
          { id: { startsWith: cleanId } },
          { uniqueId: query2 },
          { email: { equals: query2, mode: "insensitive" } }
        ]
      }
    });
    if (!targetUser) {
      return { status: 404, body: { ok: false, error: `User "${query2}" not found` } };
    }
    const amountPaise = BigInt(Math.round(amount2 * 100));
    const validPurposes = ["TOPUP", "BOOKING_PAYMENT", "BOOKING_REFUND", "GAUSHALA_SETTLEMENT", "CASHBACK", "ADJUSTMENT"];
    const enumPurpose = validPurposes.includes(purpose) ? purpose : "ADJUSTMENT";
    const idempotencyKey = `admin_credit_${targetUser.id}_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
    try {
      const creditRes = await creditWallet({
        userId: targetUser.id,
        amountPaise,
        purpose: enumPurpose,
        idempotencyKey,
        description: description || `Operational test credit of \u20B9${amount2} granted by ${authUser.name} (${authUser.role})`,
        metadata: { creditedBy: authUser.userId, role: authUser.role, requestedPurpose: purpose }
      });
      const newBalance = await getWalletBalance(targetUser.id);
      return {
        status: 200,
        body: {
          ok: true,
          message: `Successfully credited \u20B9${amount2} to ${targetUser.name}`,
          user: {
            id: targetUser.id,
            uniqueId: targetUser.uniqueId,
            name: targetUser.name,
            email: targetUser.email,
            role: targetUser.role
          },
          balance: newBalance,
          ...creditRes
        }
      };
    } catch (err) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to credit wallet" } };
    }
  }
  if (method === "POST" && pathname === "/api/wallet/withdraw") {
    return { status: 410, body: { error: "Submit an OTP-verified request through the wallet withdrawals screen" } };
  }
  if (method === "POST" && pathname === "/api/payments/webhook") {
    const webhookSignature = headers?.["x-razorpay-signature"] || headers?.["X-Razorpay-Signature"];
    if (!webhookSignature || typeof webhookSignature !== "string") {
      return { status: 400, body: { ok: false, error: "Missing webhook signature" } };
    }
    try {
      const isValid = verifyWebhookSignature(rawBody, webhookSignature);
      if (!isValid) {
        return { status: 400, body: { ok: false, error: "Invalid webhook signature" } };
      }
    } catch (err) {
      return { status: 500, body: { ok: false, error: err?.message || "Webhook verification failed" } };
    }
    let payload = {};
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { ok: false, error: "Invalid JSON payload" } };
    }
    const event = payload.event;
    const paymentEntity = payload.payload?.payment?.entity;
    const orderEntity = payload.payload?.order?.entity;
    try {
      if (event === "payment.captured" || event === "order.paid") {
        const orderId = orderEntity?.id || paymentEntity?.order_id;
        const paymentId = paymentEntity?.id;
        if (orderId) {
          const booking = await prisma.booking.findFirst({
            where: {
              OR: [
                { paymentOrderId: orderId },
                ...paymentId ? [{ paymentId }] : []
              ]
            }
          });
          if (booking) {
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                paymentStatus: "CAPTURED",
                isPaid: true,
                paymentId: paymentId || booking.paymentId,
                paymentOrderId: orderId || booking.paymentOrderId,
                paymentCapturedAt: booking.paymentCapturedAt || /* @__PURE__ */ new Date()
              }
            });
          }
        }
      } else if (event === "payment.failed") {
        const orderId = orderEntity?.id || paymentEntity?.order_id;
        const paymentId = paymentEntity?.id;
        if (orderId) {
          const booking = await prisma.booking.findFirst({
            where: {
              OR: [
                { paymentOrderId: orderId },
                ...paymentId ? [{ paymentId }] : []
              ]
            }
          });
          if (booking && booking.paymentStatus !== "CAPTURED") {
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                paymentStatus: "FAILED"
              }
            });
          }
        }
      }
      return {
        status: 200,
        body: { ok: true, received: true, event }
      };
    } catch (err) {
      console.error("[Razorpay Webhook Error]:", err);
      return {
        status: 500,
        body: { ok: false, error: "Webhook reconciliation failed" }
      };
    }
  }
  if (method === "GET" && pathname === "/api/bookings") {
    const gosala = query.get("gosala");
    const customer = query.get("customer");
    const status = query.get("status");
    try {
      const where = {};
      if (gosala) where.gosalaName = { contains: gosala, mode: "insensitive" };
      if (customer) where.customerName = { contains: customer, mode: "insensitive" };
      if (status) where.status = toPrismaStatus(status);
      if (authUser?.role === "manager" || authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser);
        where.gosalaId = { in: portfolio.map((g) => g.id) };
      } else if (authUser?.role === "driver") {
        where.OR = [
          { driverId: authUser.userId, status: { in: ["CONFIRMED", "IN_SERVICE", "COMPLETED", "CANCELLED"] } },
          { driverId: null, status: "CONFIRMED" }
        ];
      } else if (authUser?.role === "customer") {
        where.customerId = authUser.userId;
      }
      const bookings = await prisma.booking.findMany({
        where: Object.keys(where).length > 0 ? where : void 0,
        include: { driver: true, auditTrails: true },
        orderBy: { createdAt: "desc" }
      });
      return { status: 200, body: { bookings: bookings.map((booking) => formatBooking(booking, authUser?.role === "customer" && booking.customerId === authUser.userId)) } };
    } catch (err) {
      console.warn("[GET /api/bookings] DB fallback notice:", err?.message);
      return { status: 200, body: { bookings: [] } };
    }
  }
  if (method === "POST" && pathname === "/api/bookings") {
    const b = body.booking;
    if (!b || !b.id)
      return { status: 400, body: { error: "Missing booking payload" } };
    if (authUser?.role !== "customer") {
      return { status: 403, body: { error: "Only customers may create bookings" } };
    }
    const quoteToken = body.quoteToken || b.quoteToken;
    if (!quoteToken) return { status: 400, body: { error: "A current server quote is required" } };
    let quote;
    try {
      quote = verifyQuote(quoteToken, authUser.userId).values;
    } catch (err) {
      return { status: 409, body: { error: err.message } };
    }
    const quoteAnimal = String(quote.animal || "").trim().toLowerCase();
    const bAnimal = String(b.animalName || b.animal || "").trim().toLowerCase();
    if (quote.gosala !== b.gosala || b.gosalaId && quote.gosalaId !== b.gosalaId || b.animalId && quote.animalId !== b.animalId || !(bAnimal === quoteAnimal || bAnimal.startsWith(`${quoteAnimal} `) || quoteAnimal.startsWith(`${bAnimal} `)) || quote.durationMin !== Number(b.durationMin) || quote.distanceKm !== Number(b.distanceKm)) {
      return { status: 409, body: { error: "Booking no longer matches the quoted service" } };
    }
    if (authUser.role === "customer" && b.customer && b.customer.trim().toLowerCase() !== authUser.name.trim().toLowerCase()) {
      return { status: 403, body: { error: "Booking customer does not match authenticated account" } };
    }
    const quoteMoneyPairs = [
      [b.base, quote.base],
      [b.extraTime, quote.extraTime],
      [b.transport, quote.transport],
      [b.addons, quote.addons],
      [b.tax, quote.tax],
      [b.discount ?? 0, quote.discount],
      [b.total, quote.total],
      [b.commissionSnapshot, quote.commission],
      [b.commissionPct, quote.commissionPct],
      [b.taxPct, quote.taxPct],
      [b.freeKmSnapshot, quote.freeKmSnapshot],
      [b.perKmSnapshot, quote.perKmSnapshot],
      [b.extraUnitRateSnapshot, quote.extraUnitRateSnapshot],
      [b.pairSurcharge ?? 0, quote.pairSurcharge ?? 0]
    ];
    const moneyMatches = quoteMoneyPairs.every(
      ([submitted, quoted]) => Number.isFinite(Number(submitted)) && Number(submitted) === Number(quoted)
    );
    const bookingAddons = Array.isArray(b.selectedAddons) ? b.selectedAddons : [];
    const bookingAddonSelection = bookingAddons.map((item) => ({ id: String(item.id || ""), qty: Number(item.qty) }));
    const addonSelectionMatches = JSON.stringify(bookingAddonSelection) === JSON.stringify(quote.selectedAddons || []);
    if (!moneyMatches || !addonSelectionMatches) {
      return { status: 400, body: { error: "Booking quote is stale or was modified. Recalculate before submitting." } };
    }
    const payment = body.payment || {};
    const expectedPaise = Math.round(Number(quote.total) * 100);
    if (!Number.isSafeInteger(expectedPaise) || expectedPaise <= 0) {
      return { status: 400, body: { error: "The quote has an invalid payment amount" } };
    }
    const isWalletPayment = body.paymentProvider === "WALLET" || b.paymentProvider === "WALLET";
    if (!isWalletPayment) {
      if (!payment.paymentId || !payment.orderId || !payment.signature) {
        return { status: 402, body: { error: "Verified Razorpay payment is required before booking" } };
      }
      if (!Number.isSafeInteger(expectedPaise) || Number(payment.amountPaise) !== expectedPaise) {
        return { status: 402, body: { error: "Payment amount does not match the server quote" } };
      }
      const replayedBooking = await prisma.booking.findFirst({
        where: {
          OR: [
            { paymentId: payment.paymentId },
            { paymentOrderId: payment.orderId }
          ]
        },
        select: { id: true, customerId: true }
      });
      if (replayedBooking && replayedBooking.id !== b.id) {
        return {
          status: 409,
          body: { error: "This payment proof has already been applied to an existing booking" }
        };
      }
      try {
        await verifyCapturedPayment({
          paymentId: payment.paymentId,
          orderId: payment.orderId,
          signature: payment.signature,
          customerId: authUser.userId,
          quoteToken,
          amountPaise: expectedPaise,
          holdId: String(body.holdId || b.holdId || "")
        });
      } catch (err) {
        return { status: 402, body: { error: err.message || "Payment verification failed" } };
      }
    }
    try {
      const existingBooking = await prisma.booking.findUnique({ where: { id: b.id } });
      if (existingBooking) {
        if (existingBooking.customerId !== authUser.userId) {
          return { status: 409, body: { error: "Booking ID is already used by another customer" } };
        }
        return { status: 409, body: { error: "Booking request was already processed", booking: formatBooking(existingBooking) } };
      }
      const customer = await prisma.user.findUnique({ where: { id: authUser.userId } });
      if (!customer?.isActive || customer.role !== "CUSTOMER") {
        return { status: 401, body: { error: "Active customer account was not found" } };
      }
      const gosala = await prisma.gosala.findUnique({ where: { id: String(quote.gosalaId) } });
      const animal = await prisma.animal.findUnique({ where: { id: String(quote.animalId) } });
      if (!gosala?.isActive || !animal?.isActive || animal.gosalaId !== gosala.id) {
        return { status: 409, body: { error: "Quoted service is no longer available" } };
      }
      const created = await runLedgerTx(async (tx) => {
        const holdId = body.holdId || b.holdId;
        if (!holdId) throw new Error("Booking hold is required");
        await tx.$queryRaw`SELECT id FROM animals WHERE id = ${animal.id} FOR UPDATE`;
        const ownedHold = await tx.temporarySlotHold.findUnique({ where: { id: holdId } });
        if (!ownedHold || ownedHold.customerId !== authUser.userId || ownedHold.animalId !== animal.id || ownedHold.date !== b.date || ownedHold.startTime !== b.start || ownedHold.durationMin !== Number(b.durationMin) || ownedHold.status !== "ACTIVE" || ownedHold.expiresAt <= /* @__PURE__ */ new Date()) {
          throw new Error("Hold is expired, consumed, or not owned by this customer");
        }
        const heldStart = toMinutes(ownedHold.startTime);
        const heldEnd = heldStart + ownedHold.durationMin;
        const slot = await checkAnimalSlot(
          tx,
          animal.id,
          expandDateCandidates(ownedHold.date),
          ownedHold.startTime,
          ownedHold.durationMin,
          authUser.userId
        );
        if (!slot.available) throw new LedgerError(slot.reason, "CONFLICT");
        const claimedHold = await tx.temporarySlotHold.updateMany({
          where: { id: holdId, customerId: authUser.userId, animalId: animal.id, status: "ACTIVE", expiresAt: { gt: /* @__PURE__ */ new Date() } },
          data: { status: "CONSUMED", consumedAt: /* @__PURE__ */ new Date() }
        });
        if (claimedHold.count !== 1) throw new Error("Hold was already consumed");
        const walletDebit = isWalletPayment ? await debitWallet({
          userId: customer.id,
          amountPaise: expectedPaise,
          purpose: "BOOKING_PAYMENT",
          referenceId: b.id,
          idempotencyKey: `booking_pay_${b.id}`,
          description: `Devotional Seva Booking payment for ${b.id}`
        }, tx) : null;
        const createdBooking = await tx.booking.create({
          data: {
            id: b.id,
            customerId: customer.id,
            customerName: b.customer || customer.name || "Devotee",
            customerPhone: b.phone || customer.phone || "+91 98000 00000",
            gosalaId: gosala.id,
            gosalaName: gosala.name,
            animalId: animal.id,
            animalName: animal.name,
            animalType: animal.type,
            bookingDate: normalizeDateStr(ownedHold.date),
            startTime: ownedHold.startTime,
            endTime: `${String(Math.floor(heldEnd / 60)).padStart(2, "0")}:${String(heldEnd % 60).padStart(2, "0")}`,
            durationMin: ownedHold.durationMin,
            address: b.address || "Devotee Residence Altar, Hyderabad",
            distanceKm: Number(b.distanceKm) || 0,
            baseRate: quote.base,
            extraTimeFee: quote.extraTime,
            transportFee: quote.transport,
            addonsFee: quote.addons,
            taxFee: quote.tax,
            discountFee: quote.discount,
            totalAmount: quote.total,
            commissionPct: quote.commissionPct,
            commissionAmount: quote.commission,
            gosalaPayable: quote.gosalaPayable,
            status: "PAYMENT_VERIFIED",
            isPaid: true,
            paymentProvider: isWalletPayment ? "WALLET" : "RAZORPAY",
            paymentOrderId: walletDebit ? `wallet_ord_${b.id}` : payment.orderId,
            paymentId: walletDebit?.transactionId ?? payment.paymentId,
            walletTxId: walletDebit?.transactionId ?? null,
            paymentStatus: "CAPTURED",
            paymentCapturedAt: /* @__PURE__ */ new Date(),
            handoverOtp: String(crypto10.randomInt(1e3, 1e4)),
            handoverOtpVerified: false,
            freeKmSnapshot: quote.freeKmSnapshot,
            perKmSnapshot: quote.perKmSnapshot,
            extraUnitRateSnapshot: quote.extraUnitRateSnapshot,
            commissionSnapshot: quote.commission
          },
          include: { driver: true, auditTrails: true }
        });
        await recordBookingPayment({
          ...createdBooking,
          commissionRupees: quote.commission
        }, tx);
        return createdBooking;
      });
      const formatted = {
        ...formatBooking(created),
        customerEmail: b.customerEmail,
        aadhaarNumber: b.aadhaarNumber,
        devoteeGotra: b.devoteeGotra,
        devoteeFamilyMembers: b.devoteeFamilyMembers,
        ritualPurpose: b.ritualPurpose,
        specialInstructions: b.specialInstructions,
        devoteeSince: b.devoteeSince
      };
      wsHub.broadcastToChannel(
        `channel:gosala:${created.gosalaName}`,
        "ROLE_ALERT",
        {
          targetRole: "GOSALA_MANAGER",
          title: "New Booking for Feasibility Review",
          message: `${created.customerName} booked ${created.animalName} for ${created.bookingDate} (${created.startTime} - ${created.endTime})`,
          bookingId: created.id,
          gosalaId: created.gosalaId,
          priority: "HIGH",
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        }
      );
      wsHub.broadcastToChannel("channel:admin", "ROLE_ALERT", {
        targetRole: "OPERATIONS_ADMIN",
        title: "New Booking Created",
        message: `${created.customerName} booked ${created.animalName} at ${created.gosalaName}`,
        bookingId: created.id,
        priority: "NORMAL",
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      wsHub.broadcastToChannel("channel:super_admin", "ROLE_ALERT", {
        targetRole: "SUPER_ADMIN",
        title: "New Gross Booking Recorded",
        message: `Booking ${created.id}: \u20B9${created.totalAmount} (Commission: \u20B9${created.commissionAmount})`,
        bookingId: created.id,
        priority: "NORMAL",
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      wsHub.broadcastToChannel("channel:admin", "BOOKING_UPDATED", {
        booking: formatted
      });
      wsHub.broadcastToChannel("channel:super_admin", "BOOKING_UPDATED", {
        booking: formatted
      });
      wsHub.broadcastToChannel(`channel:gosala:${created.gosalaName}`, "BOOKING_UPDATED", {
        booking: formatted
      });
      const info = bookingInfo(created);
      void notifyUsers([created.customerId], messages.bookingPlaced(info));
      void notifyGosalaTeam(created.gosalaId, messages.bookingNeedsReview(info));
      return { status: 201, body: { booking: { ...formatted, handoverOtp: created.handoverOtp } } };
    } catch (err) {
      if (err instanceof LedgerError && (err.code === "INSUFFICIENT_FUNDS" || err.code === "WALLET_INACTIVE")) {
        return { status: 402, body: { error: err.message } };
      }
      console.error("Booking creation error in PostgreSQL:", err);
      const message = String(err?.message || "");
      if (message.includes("Hold is expired") || message.includes("Booking hold is required") || message.includes("Hold was already consumed") || err instanceof LedgerError && err.code === "CONFLICT") {
        return { status: 409, body: { error: message } };
      }
      if (message.includes("Unique constraint") || message.includes("Unique constraint failed")) {
        return { status: 409, body: { error: "Booking request conflicts with an existing record" } };
      }
      return { status: 500, body: { error: "Booking could not be persisted; no booking was created" } };
    }
  }
  const reviewMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/(manager|admin)-(decide|confirm)$/);
  if (method === "POST" && reviewMatch && authUser) {
    const [, id, reviewRole, operation] = reviewMatch;
    const managerReview = reviewRole === "manager";
    if (authUser.role !== "admin" && authUser.role !== "super_admin" && !(managerReview && authUser.role === "manager")) {
      return { status: 403, body: { error: "Insufficient privileges" } };
    }
    const decision = typeof body.confirm === "boolean" ? body.confirm : body.action === "reject" ? false : body.action === "approve" || body.action === "confirm" || operation === "confirm" ? true : void 0;
    if (decision === void 0) return { status: 400, body: { error: "Choose whether to confirm or reject the booking" } };
    const remark = typeof body.remark === "string" && body.remark.trim() || (decision ? "Booking review approved" : "Booking review declined");
    try {
      const [booking, actor] = await Promise.all([
        prisma.booking.findUnique({ where: { id }, select: { gosalaId: true, status: true, isPaid: true, driverId: true } }),
        prisma.user.findUnique({ where: { id: authUser.userId }, select: { id: true, name: true, role: true, isActive: true } })
      ]);
      if (!booking) return { status: 404, body: { error: "Booking not found" } };
      if (!actor?.isActive || actor.role !== authUser.dbRole && !(actor.role === "SUPER_ADMIN" && authUser.originalRole === "super_admin")) {
        return { status: 403, body: { error: "An active reviewer account is required" } };
      }
      const portfolio = authUser.role === "super_admin" ? null : await gosalasFor(authUser);
      if (portfolio && !portfolio.some((g) => g.id === booking.gosalaId)) {
        return { status: 403, body: { error: "Booking is outside your Gaushala portfolio" } };
      }
      const awaitingManager = booking.status === "PAYMENT_VERIFIED" || booking.status === "MANAGER_REVIEW";
      const explicitActingReview = !managerReview && awaitingManager && decision && body.actAsManager === true;
      if (!booking.isPaid || (managerReview ? !awaitingManager : booking.status !== "ADMIN_REVIEW" && !explicitActingReview)) {
        return { status: 409, body: { error: "The booking is no longer awaiting this review" } };
      }
      const actingManager = managerReview && authUser.role !== "manager" || explicitActingReview;
      const nextStatus = decision ? managerReview ? "ADMIN_REVIEW" : "CONFIRMED" : "REJECTED";
      const auditAction = managerReview ? decision ? "MANAGER_CONFIRMED" : "MANAGER_REJECTED" : decision ? "ADMIN_CONFIRMED" : "ADMIN_REJECTED";
      const driverName = !managerReview && decision ? body.driverName || body.driver : void 0;
      const driver = typeof driverName === "string" && driverName ? await prisma.user.findFirst({
        where: { name: { equals: driverName, mode: "insensitive" }, role: "DRIVER", isActive: true },
        select: { id: true }
      }) : null;
      if (driverName && !driver) return { status: 400, body: { error: "Choose an active driver" } };
      const updated = await prisma.$transaction(async (tx) => {
        const changed = await tx.booking.updateMany({
          where: { id, status: booking.status, isPaid: true },
          data: {
            status: nextStatus,
            ...managerReview ? { managerRemark: remark } : { adminRemark: remark },
            ...driver ? { driverId: driver.id, driverStage: 1 } : {},
            ...nextStatus === "CONFIRMED" && booking.driverId ? { driverStage: 1 } : {}
          }
        });
        if (changed.count !== 1) throw new LedgerError("The booking review has already changed", "CONFLICT");
        const auditActor = { bookingId: id, actorId: actor.id, actorRole: actor.role };
        if (explicitActingReview) {
          await tx.approvalAuditTrail.create({
            data: { ...auditActor, actorName: actor.name, action: "MANAGER_CONFIRMED", remark: "Feasibility confirmed by the acting manager" }
          });
        }
        await tx.approvalAuditTrail.create({
          data: { ...auditActor, actorName: actor.name, action: auditAction, remark }
        });
        return tx.booking.findUniqueOrThrow({ where: { id }, include: { driver: true, auditTrails: true } });
      });
      const formatted = formatBooking(updated);
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", { booking: formatted });
      wsHub.broadcastToChannel("channel:admin", "ROLE_ALERT", {
        targetRole: "OPERATIONS_ADMIN",
        title: managerReview ? decision ? actingManager ? "Acting Manager Confirmed Feasibility" : "Manager Confirmed Feasibility" : "Feasibility Review Rejected" : decision ? "Booking Confirmed by Admin" : "Booking Rejected by Admin",
        message: `Booking ${id} is now ${formatted.status}.`,
        bookingId: id,
        priority: decision && managerReview ? "HIGH" : "NORMAL",
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      });
      const info = bookingInfo(updated);
      if (managerReview) void notifyGosalaTeam(updated.gosalaId, messages.bookingManagerDecided(info, decision, remark));
      if (!decision || !managerReview) {
        void notifyUsers([updated.customerId], decision ? messages.bookingConfirmed(info) : messages.bookingRejected(info, remark));
      }
      return { status: 200, body: { booking: formatted } };
    } catch (error) {
      if (error instanceof LedgerError && error.code === "CONFLICT") {
        return { status: 409, body: { error: error.message } };
      }
      console.error("[booking review] Failed to save review", error);
      return { status: 500, body: { error: "Could not save the booking review" } };
    }
  }
  const assignDriverMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/assign-driver$/
  );
  if (method === "POST" && assignDriverMatch) {
    const denied = requireRole("admin", "super_admin", "manager", "driver");
    if (denied) return denied;
    const id = assignDriverMatch[1];
    const driverName = body.driver || body.driverName;
    const selfAssign = authUser?.role === "driver";
    const driverId = selfAssign ? authUser.userId : body.driverId;
    try {
      const b = await prisma.booking.findUnique({ where: { id } });
      if (!b) return { status: 404, body: { error: "Booking not found" } };
      if (!["PAYMENT_VERIFIED", "MANAGER_REVIEW", "ADMIN_REVIEW", "CONFIRMED"].includes(b.status)) {
        return { status: 409, body: { error: "Driver assignment is closed for this booking" } };
      }
      if (selfAssign && (b.status !== "CONFIRMED" || b.driverId && b.driverId !== driverId)) {
        return { status: 409, body: { error: "This trip is unavailable" } };
      }
      if (authUser?.role === "manager" || authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser);
        if (!portfolio.some((g) => g.id === b.gosalaId)) {
          return { status: 403, body: { error: "Booking is outside your Gaushala portfolio" } };
        }
      }
      if (!driverId && !driverName) return { status: 400, body: { error: "Choose an active driver" } };
      const drivers = await prisma.user.findMany({
        where: {
          role: "DRIVER",
          isActive: true,
          ...driverId ? { id: String(driverId) } : { name: { equals: String(driverName), mode: "insensitive" } }
        },
        take: 2
      });
      if (drivers.length !== 1) return { status: 400, body: { error: "Choose a uniquely identified active driver" } };
      const [driver] = drivers;
      const assigned = await prisma.booking.updateMany({
        where: { id, status: b.status, driverId: b.driverId, driverStage: b.driverStage },
        data: {
          driverId: driver.id,
          driverStage: b.status === "CONFIRMED" ? Math.max(1, b.driverStage) : 0,
          driverPhone: driver.phone
        }
      });
      if (assigned.count !== 1) return { status: 409, body: { error: "Driver assignment has changed. Refresh and try again." } };
      const updated = await prisma.booking.findUniqueOrThrow({
        where: { id },
        include: { driver: true, auditTrails: true }
      });
      const formatted = formatBooking(updated);
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted
      });
      if (driver) {
        wsHub.broadcastToChannel(`channel:driver:${driver.name}`, "ROLE_ALERT", {
          targetRole: "DRIVER",
          title: "New Trip Assigned!",
          message: `You are assigned to trip ${id} for ${updated.customerName} at ${updated.gosalaName}`,
          bookingId: id,
          priority: "HIGH",
          timestamp: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
      return { status: 200, body: { booking: formatted } };
    } catch (e) {
      console.error("[assign-driver] DB error:", e?.message);
      return { status: 500, body: { error: e?.message || "Failed to assign driver" } };
    }
  }
  const advanceStageMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/advance-stage$/
  );
  if (method === "POST" && advanceStageMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager");
    if (denied) return denied;
    const id = advanceStageMatch[1];
    try {
      const b = await prisma.booking.findUnique({ where: { id } });
      if (!b) return { status: 404, body: { error: "Booking not found" } };
      if (!await canOperateBooking(authUser, b)) {
        return { status: 403, body: { error: "You cannot change this trip's stage" } };
      }
      if (!b.driverId || !["CONFIRMED", "IN_SERVICE"].includes(b.status)) {
        return { status: 409, body: { error: "The trip is not ready to advance" } };
      }
      if (b.driverStage === 1) {
        return { status: 409, body: { error: "The Gaushala must confirm boarding before transit starts" } };
      }
      if (b.driverStage === 5 && !b.handoverOtpVerified) {
        return {
          status: 403,
          body: {
            error: "Handover OTP Verification required before starting ceremony service at devotee altar."
          }
        };
      }
      const stage = Math.min(b.driverStage + 1, 9);
      const status = stage >= 9 ? "COMPLETED" : stage >= 6 ? "IN_SERVICE" : b.status;
      const updated = await prisma.booking.update({
        where: { id, status: b.status, driverStage: b.driverStage, driverId: b.driverId },
        data: {
          driverStage: stage,
          status
        },
        include: { driver: true, auditTrails: true }
      });
      const formatted = formatBooking(updated);
      wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
        bookingId: id,
        stage,
        status: toFrontendStatus(status)
      });
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted
      });
      return { status: 200, body: { booking: formatted } };
    } catch (e) {
      if (e?.code === "P2025") return { status: 409, body: { error: "The trip's stage has changed" } };
      console.error("[advance-stage] DB error:", e?.message);
      return { status: 500, body: { error: e?.message || "Failed to advance stage" } };
    }
  }
  const setStageMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/(set-stage|driver-stage)$/
  );
  if (method === "POST" && setStageMatch) {
    if (process.env.NODE_ENV === "production") {
      return { status: 404, body: { error: "Trip stage reset is unavailable" } };
    }
    const denied = requireRole("driver", "admin", "super_admin", "manager");
    if (denied) return denied;
    const id = setStageMatch[1];
    const targetStage = body.stage;
    if (!Number.isInteger(targetStage) || targetStage < 1 || targetStage > 9) {
      return { status: 400, body: { error: "Choose a valid trip stage" } };
    }
    const b = await prisma.booking.findUnique({ where: { id } });
    if (!b) return { status: 404, body: { error: "Booking not found" } };
    const st = String(b.status).toUpperCase();
    if (st === "REJECTED" || st === "CANCELLED" || st === "REFUNDED" || st === "DECLINED") {
      return { status: 400, body: { error: "Cannot set transit stage: booking is cancelled or declined." } };
    }
    if (!await canOperateBooking(authUser, b)) {
      return { status: 403, body: { error: "You cannot change this trip's stage" } };
    }
    const status = targetStage >= 9 ? "COMPLETED" : targetStage >= 4 ? "IN_SERVICE" : "CONFIRMED";
    const updated = await prisma.booking.update({
      where: { id },
      data: {
        driverStage: targetStage,
        status
      },
      include: { driver: true, auditTrails: true }
    });
    const formatted = formatBooking(updated);
    wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
      bookingId: id,
      stage: targetStage,
      status: toFrontendStatus(status)
    });
    wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
      booking: formatted
    });
    return { status: 200, body: { booking: formatted } };
  }
  const verifyOtpMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/verify-handover-otp$/);
  if (method === "POST" && verifyOtpMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager");
    if (denied) return denied;
    const id = verifyOtpMatch[1];
    const submittedOtp = String(body.otp || "").trim();
    let booking = null;
    try {
      booking = await prisma.booking.findUnique({
        where: { id },
        include: { driver: true, auditTrails: true }
      });
    } catch {
      booking = null;
    }
    if (!booking) {
      return { status: 404, body: { success: false, error: "Booking not found" } };
    }
    if (!await canOperateBooking(authUser, booking)) {
      return { status: 403, body: { success: false, error: "You cannot verify handover for this trip" } };
    }
    if (booking.driverStage !== 5 || !booking.driverId || !["CONFIRMED", "IN_SERVICE"].includes(booking.status)) {
      return { status: 409, body: { success: false, error: "The trip is not awaiting handover" } };
    }
    if (!booking.handoverOtp || submittedOtp !== booking.handoverOtp) {
      return {
        status: 400,
        body: {
          success: false,
          error: "Invalid Handover OTP. Please ask the devotee for the 4-digit code shown on their screen."
        }
      };
    }
    const verifiedAt = /* @__PURE__ */ new Date();
    try {
      const updated = await prisma.booking.update({
        where: { id, driverStage: 5, status: booking.status, driverId: booking.driverId },
        data: {
          handoverOtpVerified: true,
          handoverOtpVerifiedAt: verifiedAt,
          driverStage: 6,
          // Advance to Stage 6: Service Started / At Altar
          status: "IN_SERVICE",
          auditTrails: {
            create: {
              actorRole: authUser.dbRole,
              actorName: authUser.name,
              actorId: authUser.userId,
              action: "HANDOVER_VERIFIED",
              remark: "Customer handover verified."
            }
          }
        },
        include: { driver: true, auditTrails: true }
      });
      const formatted = formatBooking(updated);
      wsHub.broadcastToChannel(`channel:booking:${id}`, "HANDOVER_VERIFIED", {
        bookingId: id,
        stage: 6,
        status: "In Service",
        verifiedAt: verifiedAt.toISOString()
      });
      wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
        bookingId: id,
        stage: 6,
        status: "In Service"
      });
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Animal handover verified successfully! Ceremony started.",
          booking: formatted
        }
      };
    } catch (err) {
      console.error("[verify-handover-otp] DB error:", err?.message);
      return { status: 500, body: { success: false, error: err?.message || "Failed to verify OTP" } };
    }
  }
  const handoverBovineMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/handover-bovine$/);
  if (method === "POST" && handoverBovineMatch) {
    const denied = requireRole("manager", "admin", "super_admin");
    if (denied) return denied;
    const id = handoverBovineMatch[1];
    try {
      const existing = await prisma.booking.findUnique({ where: { id }, include: { driver: true, auditTrails: true } });
      if (!existing) return { status: 404, body: { error: "Booking not found" } };
      if (!await canOperateBooking(authUser, existing)) return { status: 403, body: { error: "Booking is outside your portfolio" } };
      const current = formatBooking(existing);
      if (current.bovineHandedOver) return { status: 200, body: { success: true, booking: current } };
      if (existing.status !== "CONFIRMED" || existing.driverStage !== 1 || !existing.driverId) {
        return { status: 409, body: { error: "Assign a driver and confirm the booking before boarding" } };
      }
      const actor = await prisma.user.findUnique({ where: { id: authUser.userId } });
      if (!actor?.isActive) return { status: 403, body: { error: "An active staff account is required" } };
      const updated = await prisma.booking.update({
        where: { id, status: "CONFIRMED", driverStage: 1, driverId: existing.driverId },
        data: {
          driverStage: 2,
          auditTrails: { create: {
            actorId: actor.id,
            actorRole: actor.role,
            actorName: actor.name,
            action: "STAGE_ADVANCED",
            remark: "Animal handed over to the assigned driver."
          } }
        },
        include: { driver: true, auditTrails: true }
      });
      const booking = formatBooking(updated);
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", { booking });
      return { status: 200, body: { success: true, booking } };
    } catch (err) {
      if (err?.code === "P2025") return { status: 409, body: { error: "The trip has already changed. Refresh and try again." } };
      console.error("[handover-bovine]", err);
      return { status: 503, body: { error: "Could not save the boarding confirmation" } };
    }
  }
  const telemetryMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/telemetry$/);
  if (method === "POST" && telemetryMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager");
    if (denied) return denied;
    const id = telemetryMatch[1];
    const tick = {
      bookingId: id,
      lat: body.lat,
      lng: body.lng,
      bearing: body.bearing || 0,
      speedKmh: body.speedKmh || 0,
      etaMinutes: body.etaMinutes || 0,
      distanceRemainingKm: body.distanceRemainingKm || 0,
      stage: body.stage || 4,
      stageLabel: body.stageLabel || "Live Driver Phone GPS",
      timestamp: Date.now()
    };
    driverLiveLocations.set(id, {
      ...tick,
      lastUpdated: (/* @__PURE__ */ new Date()).toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      })
    });
    wsHub.broadcastToChannel(`channel:booking:${id}`, "GPS_TICK", tick);
    return { status: 200, body: { ok: true, tick } };
  }
  const driverLocMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/driver-location$/
  );
  if (method === "GET" && driverLocMatch) {
    const id = driverLocMatch[1];
    if (!authUser || !canUseLiveTracking(authUser)) {
      return { status: 403, body: { error: "Live tracking is not enabled for this role" } };
    }
    const accessBooking = await prisma.booking.findUnique({ where: { id } });
    if (!accessBooking) return { status: 404, body: { error: "Booking not found" } };
    if (!canAccessBooking(authUser, accessBooking)) {
      return { status: 403, body: { error: "You are not authorized to track this booking" } };
    }
    const live = driverLiveLocations.get(id);
    if (live) {
      return { status: 200, body: { ok: true, location: live } };
    }
    const b = accessBooking;
    if (!b) return { status: 404, body: { error: "Booking not found" } };
    const gosalaCoords = {
      "Shri Krishna Gaushala": [18.5074, 73.8077],
      "Nandini Goseva Sadan": [18.559, 73.7868],
      "Gopal Gaushala Trust": [18.5482, 73.9034],
      "Vrindavan Goshala": [18.4967, 73.9417],
      "Kamdhenu Seva Kendra": [18.5987, 73.7628]
    };
    const origin = gosalaCoords[b.gosalaName] || [18.5074, 73.8077];
    const dest = [origin[0] + 0.035, origin[1] + 0.045];
    const stage = b.driverStage;
    const isEnRoute = stage >= 4 && stage < 7;
    const pos = stage >= 5 ? dest : isEnRoute ? [(origin[0] + dest[0]) / 2, (origin[1] + dest[1]) / 2] : origin;
    const distRemaining = isEnRoute ? Math.round(b.distanceKm * 0.4 * 10) / 10 : stage >= 5 ? 0 : b.distanceKm;
    const fallbackLoc = {
      bookingId: id,
      lat: pos[0],
      lng: pos[1],
      bearing: isEnRoute ? 45 : 0,
      speedKmh: isEnRoute ? 32 : 0,
      etaMinutes: isEnRoute ? Math.max(1, Math.round(distRemaining / 32 * 60)) : 0,
      distanceRemainingKm: distRemaining,
      stage,
      stageLabel: stage >= 7 ? "Completed" : stage >= 5 ? "Arrived" : isEnRoute ? "En Route" : "Preparing",
      lastUpdated: (/* @__PURE__ */ new Date()).toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      }),
      timestamp: Date.now()
    };
    return { status: 200, body: { ok: true, location: fallbackLoc } };
  }
  const customerDetailsMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/customer-details$/
  );
  if (method === "GET" && customerDetailsMatch) {
    const id = customerDetailsMatch[1];
    let b = null;
    try {
      b = await prisma.booking.findUnique({
        where: { id },
        include: {
          customer: true,
          gosala: true,
          animal: true,
          driver: true,
          auditTrails: true
        }
      });
    } catch {
      b = null;
    }
    if (!b) return { status: 404, body: { error: "Booking not found" } };
    if (!authUser || !canAccessBooking(authUser, b)) {
      return { status: 403, body: { error: "You are not authorized to view this customer data" } };
    }
    let totalBookings = 1;
    try {
      if (b.customerId) {
        totalBookings = await prisma.booking.count({
          where: { customerId: b.customerId }
        });
      }
    } catch {
    }
    const dossier = {
      bookingId: b.id,
      customer: {
        id: b.customer?.id || b.customerId || "CUST-101",
        name: b.customerName || b.customer,
        phone: b.customerPhone || b.phone,
        email: b.customerEmail || b.customer?.email || `${(b.customerName || b.customer || "devotee").toLowerCase().replace(/\s+/g, ".")}@gmail.com`,
        memberSince: b.devoteeSince || (b.customer?.createdAt ? new Date(b.customer.createdAt).toLocaleDateString("en-IN", {
          month: "short",
          year: "numeric"
        }) : "Aug 2024"),
        idType: "Aadhaar / National ID Card",
        idNumber: b.aadhaarNumber || "XXXX-XXXX-4912",
        idStatus: "Verified Devotee",
        totalBookingsCount: Math.max(1, totalBookings || 4),
        gotra: b.devoteeGotra || "Kashyapa",
        familyMembers: b.devoteeFamilyMembers || "Ananya (Self), Rajesh (Husband)"
      },
      ceremony: {
        ritualPurpose: b.ritualPurpose || "Griha Pravesh & Kamadhenu Puja",
        animal: b.animalName || b.animal,
        animalType: b.animalType === "COW" || b.animalType === "Cow" ? "Cow" : b.animalType === "BULL" || b.animalType === "Bull" ? "Bull" : "Calf",
        gosala: b.gosalaName || b.gosala,
        date: normalizeDateStr(b.bookingDate || b.date),
        timeSlot: `${b.startTime || b.start} - ${b.endTime || b.end}`,
        durationMin: b.durationMin,
        serviceAddress: b.address,
        distanceKm: b.distanceKm,
        specialInstructions: b.specialInstructions || "Ground-floor portico ready, clean water bucket and sacred green grass feeding protocol."
      },
      payment: {
        totalPaid: b.totalAmount ?? b.total ?? 0,
        baseRate: b.baseRate ?? b.base ?? 0,
        extraTime: b.extraTimeFee ?? b.extraTime ?? 0,
        transport: b.transportFee ?? b.transport ?? 0,
        addons: b.addonsFee ?? b.addons ?? 0,
        tax: b.taxFee ?? b.tax ?? 0,
        isPaid: b.isPaid ?? b.paid ?? true,
        paymentMethod: "UPI Online (Secured in Escrow)",
        transactionRef: `UPI-TXN-${b.id.replace("-", "")}`
      },
      logistics: {
        driver: b.driver?.name || b.driver || null,
        driverStage: b.driverStage ?? 0,
        status: toFrontendStatus(b.status)
      }
    };
    return { status: 200, body: { ok: true, details: dossier } };
  }
  if (method === "GET" && pathname === "/api/managers") {
    try {
      let managerUsers = await prisma.user.findMany({
        where: { role: "GOSALA_MANAGER" },
        include: {
          managerAssignments: {
            include: {
              gosala: {
                include: { animals: true }
              }
            }
          }
        },
        orderBy: { createdAt: "desc" }
      });
      managerUsers = managerUsers.filter((user) => !metadataObject(user.metadata).archivedAt);
      if (authUser?.role === "manager") {
        managerUsers = managerUsers.filter(
          (u) => u.id === authUser.userId || u.email?.toLowerCase() === authUser.email?.toLowerCase()
        );
      } else if (authUser?.role === "admin") {
        const adminEmail = (authUser.email || "").toLowerCase().trim();
        const adminId = authUser.userId || "";
        const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } });
        const myGosalaIds = allGosalas.filter((g) => {
          const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
          const gEmail = (g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "").toLowerCase().trim();
          const gAdminId = g.adminId || meta.adminId;
          if (gAdminId && adminId && gAdminId !== adminId) return false;
          if (gEmail && adminEmail && gEmail !== adminEmail) return false;
          const idMatch = Boolean(adminId && gAdminId === adminId);
          const emailMatch = Boolean(adminEmail && gEmail === adminEmail);
          return idMatch || emailMatch;
        }).map((g) => g.id);
        if (myGosalaIds.length === 0) {
          return { status: 200, body: { managers: [] } };
        }
        managerUsers = managerUsers.filter((u) => {
          if (!u.managerAssignments || u.managerAssignments.length === 0) return false;
          return u.managerAssignments.some((ma) => myGosalaIds.includes(ma.gosalaId));
        }).map((u) => ({
          ...u,
          managerAssignments: (u.managerAssignments || []).filter((ma) => myGosalaIds.includes(ma.gosalaId))
        }));
      } else if (authUser?.role === "super_admin") {
        const portfolioFilter = query.get("portfolio") || query.get("admin");
        if (portfolioFilter && portfolioFilter !== "All" && portfolioFilter !== "all") {
          const filterLower = portfolioFilter.toLowerCase();
          managerUsers = managerUsers.filter((u) => {
            if (!u.managerAssignments || u.managerAssignments.length === 0) return true;
            return u.managerAssignments.some((ma) => {
              const meta = getGosalaMeta(ma.gosalaId || "", ma.gosala?.name || "");
              const govName = (ma.gosala?.adminName || meta.governingAdminName || meta.adminName || "").toLowerCase();
              const govEmail = (ma.gosala?.adminEmail || meta.governingAdminEmail || "").toLowerCase();
              const govId = ma.gosala?.adminId || meta.adminId || "";
              return govName.includes(filterLower) || govEmail.includes(filterLower) || govId === portfolioFilter;
            });
          });
        }
      }
      return {
        status: 200,
        body: { managers: managerUsers.map(formatManagerUser) }
      };
    } catch (err) {
      console.warn("Error fetching managers:", err?.message);
      return { status: 200, body: { managers: [] } };
    }
  }
  if (method === "POST" && pathname === "/api/managers") {
    try {
      const rawGosalas = Array.isArray(body.gosalas) ? body.gosalas : body.gosala ? [body.gosala] : [];
      if (authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser);
        if (!rawGosalas.length || rawGosalas.some((key) => !portfolio.some((g) => g.id === key || g.name === key))) {
          return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } };
        }
      }
      const email = (body.email || `manager_${Date.now()}@gomaa.in`).trim().toLowerCase();
      const cleanName = (body.name || "Gaushala Manager").trim();
      const cleanPhone = (body.phone || "+91 98000 00000").trim();
      let user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: { equals: email, mode: "insensitive" } },
            ...body.id ? [{ id: body.id }] : []
          ]
        }
      });
      if (user && (user.role !== "GOSALA_MANAGER" || !await canManageCustodian(authUser, user.id))) {
        return { status: 403, body: { ok: false, error: "This account is outside your manager portfolio" } };
      }
      const rawPassword = typeof body.password === "string" ? body.password.trim() : "";
      if (rawPassword && !isPasswordHash(rawPassword) && rawPassword.length < 8) {
        return { status: 400, body: { error: "Passwords must be at least 8 characters" } };
      }
      const securePassword = rawPassword ? isPasswordHash(rawPassword) ? rawPassword : hashPassword(rawPassword) : void 0;
      if (!user) {
        if (!securePassword) {
          return { status: 400, body: { error: "An initial password of at least 8 characters is required" } };
        }
        const uniqueId = await generateGuaranteedUniqueId("GOSALA_MANAGER", cleanPhone);
        user = await prisma.user.create({
          data: {
            uniqueId,
            name: cleanName,
            email,
            phone: cleanPhone,
            role: "GOSALA_MANAGER",
            isActive: body.status !== "Inactive",
            password: securePassword
          }
        });
      } else {
        if (!user.uniqueId) {
          const uniqueId = await generateGuaranteedUniqueId("GOSALA_MANAGER", cleanPhone);
          try {
            await prisma.user.update({
              where: { id: user.id },
              data: { uniqueId }
            });
            user.uniqueId = uniqueId;
          } catch {
          }
        }
        user = await prisma.user.update({
          where: { id: user.id },
          data: {
            name: cleanName,
            phone: cleanPhone,
            role: "GOSALA_MANAGER",
            isActive: body.status !== "Inactive",
            ...securePassword ? { password: securePassword } : {}
          }
        });
      }
      try {
        await getOrCreateWallet(user.id);
      } catch {
      }
      for (const gNameOrId of rawGosalas) {
        if (!gNameOrId || gNameOrId === "Unassigned") continue;
        const targetGosala = await prisma.gosala.findFirst({
          where: {
            OR: [{ id: gNameOrId }, { name: gNameOrId }]
          }
        });
        if (!targetGosala) {
          if (authUser?.role === "admin") {
            return {
              status: 403,
              body: {
                ok: false,
                error: `Forbidden: Gaushala "${gNameOrId}" is outside your operational portfolio`
              }
            };
          }
          continue;
        }
        if (targetGosala) {
          await prisma.gosalaManagerAssignment.deleteMany({
            where: {
              gosalaId: targetGosala.id,
              NOT: { userId: user.id }
            }
          });
          await prisma.gosalaManagerAssignment.upsert({
            where: {
              userId_gosalaId: {
                userId: user.id,
                gosalaId: targetGosala.id
              }
            },
            create: {
              userId: user.id,
              gosalaId: targetGosala.id,
              region: body.region || targetGosala.region,
              status: "Active"
            },
            update: {
              status: "Active"
            }
          });
          const canonicalMgrId = user.uniqueId || (user.id.startsWith("MGR-") ? user.id : `MGR-${user.id.slice(0, 8)}`);
          saveGosalaMeta(targetGosala.id, targetGosala.name, {
            managerId: canonicalMgrId,
            managerName: user.name,
            caretaker: user.name,
            isActingManager: false,
            actAsManagerMyself: false
          });
        }
      }
      const updatedUser = await prisma.user.findUnique({
        where: { id: user.id },
        include: {
          managerAssignments: {
            include: {
              gosala: {
                include: { animals: true }
              }
            }
          }
        }
      });
      return { status: 201, body: { manager: formatManagerUser(updatedUser) } };
    } catch (err) {
      console.error("Error creating manager in DB:", err);
      return { status: 500, body: { error: err.message || "Failed to create manager" } };
    }
  }
  const putMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)$/);
  if (method === "PUT" && putMgrMatch) {
    const id = putMgrMatch[1];
    const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id;
    const user = await prisma.user.findFirst({
      where: {
        role: "GOSALA_MANAGER",
        OR: [
          { id },
          { id: cleanId },
          { id: { startsWith: cleanId } },
          { uniqueId: id },
          { uniqueId: { equals: id, mode: "insensitive" } },
          { email: id },
          { name: id }
        ]
      }
    });
    if (!user) return { status: 404, body: { error: "Manager user not found" } };
    if (!await canManageCustodian(authUser, user.id)) {
      return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } };
    }
    const targetGosalas = Array.isArray(body.gosalas) ? body.gosalas : body.gosala ? [body.gosala] : [];
    if (authUser?.role === "admin" && targetGosalas.length) {
      const portfolio = await gosalasFor(authUser);
      if (targetGosalas.some((key) => !portfolio.some((g) => g.id === key || g.name === key))) {
        return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } };
      }
    }
    const raw = typeof body.password === "string" ? body.password.trim() : "";
    if (raw && !isPasswordHash(raw) && raw.length < 8) {
      return { status: 400, body: { error: "Passwords must be at least 8 characters" } };
    }
    await prisma.user.update({
      where: { id: user.id },
      data: {
        name: body.name || user.name,
        email: body.email || user.email,
        phone: body.phone || user.phone,
        isActive: body.isActive !== void 0 ? Boolean(body.isActive) : user.isActive,
        password: raw ? isPasswordHash(raw) ? raw : hashPassword(raw) : void 0
      }
    });
    if (body.gosalas !== void 0 || body.gosala !== void 0) {
      await prisma.gosalaManagerAssignment.deleteMany({
        where: { userId: user.id }
      });
      try {
        const allActiveGosalas = await prisma.gosala.findMany({ where: { isActive: true } });
        const uId = user.id;
        const uCleanId = uId.startsWith("MGR-") ? uId.replace(/^MGR-/, "") : uId;
        for (const g of allActiveGosalas) {
          const meta = getGosalaMeta(g.id, g.name);
          const isMgr = meta.managerId === uId || meta.managerId === `MGR-${uCleanId.slice(0, 4)}` || meta.managerId === uCleanId;
          if (isMgr) {
            const isRetained = targetGosalas.some((tg) => tg === g.id || tg.toLowerCase() === g.name.toLowerCase());
            if (!isRetained) {
              saveGosalaMeta(g.id, g.name, {
                managerId: "",
                managerName: "None (Admin Custody)",
                caretaker: "None (Admin Custody)",
                isActingManager: true,
                actAsManagerMyself: true
              });
            }
          }
        }
      } catch {
      }
      for (const gNameOrId of targetGosalas) {
        if (!gNameOrId || gNameOrId === "Unassigned") continue;
        const targetGosala = await prisma.gosala.findFirst({
          where: {
            OR: [{ id: gNameOrId }, { name: gNameOrId }]
          }
        });
        if (!targetGosala) {
          if (authUser?.role === "admin") {
            return {
              status: 403,
              body: {
                ok: false,
                error: `Forbidden: Gaushala "${gNameOrId}" is outside your operational portfolio`
              }
            };
          }
          continue;
        }
        if (targetGosala) {
          await prisma.gosalaManagerAssignment.deleteMany({
            where: {
              gosalaId: targetGosala.id,
              NOT: { userId: user.id }
            }
          });
          await prisma.gosalaManagerAssignment.create({
            data: {
              userId: user.id,
              gosalaId: targetGosala.id,
              region: body.region || targetGosala.region,
              status: "Active"
            }
          });
          const canonicalMgrId = user.uniqueId || (user.id.startsWith("MGR-") ? user.id : `MGR-${user.id.slice(0, 8)}`);
          saveGosalaMeta(targetGosala.id, targetGosala.name, {
            managerId: canonicalMgrId,
            managerName: user.name,
            caretaker: user.name,
            isActingManager: false,
            actAsManagerMyself: false
          });
        }
      }
    }
    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true }
            }
          }
        }
      }
    });
    return { status: 200, body: { ok: true, manager: formatManagerUser(updatedUser) } };
  }
  const toggleMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)\/toggle$/);
  if (method === "PATCH" && toggleMgrMatch) {
    const id = toggleMgrMatch[1];
    const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id;
    const user = await prisma.user.findFirst({
      where: {
        role: "GOSALA_MANAGER",
        OR: [
          { id },
          { id: cleanId },
          { id: { startsWith: cleanId } },
          { uniqueId: id },
          { uniqueId: { equals: id, mode: "insensitive" } },
          { email: id },
          { name: id }
        ]
      },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true }
            }
          }
        }
      }
    });
    if (!user)
      return { status: 404, body: { error: "Manager assignment not found" } };
    if (!await canManageCustodian(authUser, user.id)) {
      return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } };
    }
    const nextActive = !user.isActive;
    await prisma.user.update({
      where: { id: user.id },
      data: { isActive: nextActive }
    });
    await prisma.gosalaManagerAssignment.updateMany({
      where: { userId: user.id },
      data: { status: nextActive ? "Active" : "Inactive" }
    });
    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true }
            }
          }
        }
      }
    });
    return { status: 200, body: { manager: formatManagerUser(updatedUser) } };
  }
  const delMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)$/);
  if (method === "DELETE" && delMgrMatch) {
    try {
      const rawParam = delMgrMatch[1];
      const id = decodeURIComponent(rawParam).trim();
      const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id;
      const user = await prisma.user.findFirst({
        where: {
          role: "GOSALA_MANAGER",
          OR: [
            { id },
            { id: cleanId },
            { id: { startsWith: cleanId } },
            { uniqueId: id },
            { uniqueId: { equals: id, mode: "insensitive" } },
            { email: { equals: id, mode: "insensitive" } },
            { name: { equals: id, mode: "insensitive" } }
          ]
        }
      });
      if (user && !await canManageCustodian(authUser, user.id)) {
        return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } };
      }
      if (user) await archiveAccount(user.id);
      return { status: 200, body: { success: true } };
    } catch (err) {
      console.error("[DELETE /api/managers/:id] Error deleting manager:", err?.message);
      return { status: 500, body: { error: err?.message || "Failed to delete manager" } };
    }
  }
  if (method === "GET" && (pathname === "/api/pricing-config" || pathname === "/api/pricing/config")) {
    try {
      let cfg = await prisma.masterPricingConfig.findFirst();
      if (!cfg) {
        cfg = await prisma.masterPricingConfig.create({
          data: {
            id: 1,
            standardMin: 60,
            extraUnitMin: 30,
            extraUnitRate: 500,
            freeKm: 5,
            perKm: 50,
            taxPct: 12,
            commissionPct: DEFAULT_PLATFORM_BP / 100,
            maxDurationMin: 240,
            bufferMin: 30,
            rounding: "Nearest \u20B910",
            updatedByRole: "SUPER_ADMIN",
            updatedByName: "Super Admin"
          }
        });
      }
      const { platformBp } = await getWalletConfig();
      return { status: 200, body: { config: { ...cfg, commissionPct: platformBp / 100 } } };
    } catch (err) {
      console.warn("[GET /api/pricing-config] DB fallback notice:", err?.message);
      return {
        status: 200,
        body: {
          config: {
            id: 1,
            standardMin: 60,
            extraUnitMin: 30,
            extraUnitRate: 500,
            freeKm: 5,
            perKm: 50,
            taxPct: 12,
            commissionPct: DEFAULT_PLATFORM_BP / 100,
            maxDurationMin: 240,
            bufferMin: 30,
            rounding: "Nearest \u20B910",
            samagriGaushalaCutPct: 90,
            transportPassThroughPct: 100,
            autoSweepEnabled: true,
            disbursementCycle: "CONTINUOUS_T_PLUS_ONE",
            autoSweepHour: 23,
            autoSweepMinute: 59,
            updatedByRole: "SUPER_ADMIN",
            updatedByName: "Super Admin"
          }
        }
      };
    }
  }
  if ((method === "PUT" || method === "PATCH") && (pathname === "/api/pricing-config" || pathname === "/api/pricing/config")) {
    if (authUser?.role !== "super_admin") {
      return {
        status: 403,
        body: {
          error: "Unauthorized: Super Admin is the sole authority for platform pricing and commission rules."
        }
      };
    }
    const patch = body.patch || body;
    if (patch.rounding !== void 0 && !["Nearest \u20B910", "Nearest \u20B91", "Round up \u20B950"].includes(patch.rounding)) {
      return { status: 400, body: { error: "Choose a supported distance rounding rule" } };
    }
    if (patch.maxRadiusKm !== void 0 && (!Number.isInteger(patch.maxRadiusKm) || patch.maxRadiusKm < 1 || patch.maxRadiusKm > 500)) {
      return { status: 400, body: { error: "Service radius must be between 1 and 500 km" } };
    }
    try {
      const cfg = await runLedgerTx(async (tx) => {
        const platformBp = patch.commissionPct === void 0 ? (await getWalletConfig(tx)).platformBp : (await setPlatformBp(Math.round(Number(patch.commissionPct) * 100), authUser, tx)).platformBp;
        const commissionPct = platformBp / 100;
        return tx.masterPricingConfig.upsert({
          where: { id: 1 },
          create: {
            id: 1,
            standardMin: Number(patch.standardMin) || 60,
            extraUnitMin: Number(patch.extraUnitMin) || 30,
            extraUnitRate: Number(patch.extraUnitRate) || 500,
            freeKm: Number(patch.freeKm) || 5,
            perKm: Number(patch.perKm) || 50,
            taxPct: Number(patch.taxPct) || 12,
            commissionPct,
            maxDurationMin: Number(patch.maxDurationMin) || 240,
            maxRadiusKm: patch.maxRadiusKm,
            bufferMin: Number(patch.bufferMin) || 30,
            rounding: patch.rounding || "Nearest \u20B910",
            updatedByRole: "SUPER_ADMIN",
            updatedByName: authUser.name
          },
          update: {
            standardMin: patch.standardMin !== void 0 ? Number(patch.standardMin) : void 0,
            extraUnitMin: patch.extraUnitMin !== void 0 ? Number(patch.extraUnitMin) : void 0,
            extraUnitRate: patch.extraUnitRate !== void 0 ? Number(patch.extraUnitRate) : void 0,
            freeKm: patch.freeKm !== void 0 ? Number(patch.freeKm) : void 0,
            perKm: patch.perKm !== void 0 ? Number(patch.perKm) : void 0,
            taxPct: patch.taxPct !== void 0 ? Number(patch.taxPct) : void 0,
            commissionPct,
            maxDurationMin: patch.maxDurationMin !== void 0 ? Number(patch.maxDurationMin) : void 0,
            maxRadiusKm: patch.maxRadiusKm,
            bufferMin: patch.bufferMin !== void 0 ? Number(patch.bufferMin) : void 0,
            rounding: patch.rounding || void 0,
            updatedByRole: "SUPER_ADMIN",
            updatedByName: authUser.name
          }
        });
      });
      updateCachedPricingConfig(cfg);
      return { status: 200, body: { config: cfg } };
    } catch (err) {
      if (err instanceof LedgerError) {
        return { status: err.code === "CONFLICT" ? 409 : 400, body: { error: err.message } };
      }
      console.error("[PUT/PATCH /api/pricing-config] DB error:", err?.message);
      return { status: 500, body: { error: err?.message || "Failed to update pricing config" } };
    }
  }
  if (method === "GET" && pathname === "/api/settlements") {
    try {
      let allowedGosalaNames = null;
      if (authUser?.role === "manager") {
        const assignments = await prisma.gosalaManagerAssignment.findMany({
          where: { userId: authUser.userId, status: "Active" },
          include: { gosala: true }
        });
        const dbNames = assignments.map((a) => a.gosala?.name).filter(Boolean);
        const myAssigned = Array.from(/* @__PURE__ */ new Set([...dbNames, ...authUser.gosalaNames || []]));
        if (myAssigned.length === 0) {
          return { status: 200, body: { settlements: [] } };
        }
        allowedGosalaNames = myAssigned;
      } else if (authUser?.role === "admin") {
        const adminEmail = (authUser.email || "").toLowerCase().trim();
        const adminId = authUser.userId || "";
        const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } });
        const myGosalaNames = allGosalas.filter((g) => {
          const meta = g.metadata && typeof g.metadata === "object" ? g.metadata : getGosalaMeta(g.id, g.name);
          const gEmail = (g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "").toLowerCase().trim();
          const gAdminId = g.adminId || meta.adminId;
          if (gAdminId && adminId && gAdminId !== adminId) return false;
          if (gEmail && adminEmail && gEmail !== adminEmail) return false;
          return Boolean(adminId && gAdminId === adminId || adminEmail && gEmail === adminEmail);
        }).map((g) => g.name);
        if (myGosalaNames.length === 0) {
          return { status: 200, body: { settlements: [] } };
        }
        allowedGosalaNames = myGosalaNames;
      }
      const batches = await prisma.settlementBatch.findMany({
        where: allowedGosalaNames ? { gosalaName: { in: allowedGosalaNames } } : {},
        orderBy: { createdAt: "desc" }
      });
      return { status: 200, body: { settlements: batches.map(formatSettlement) } };
    } catch (err) {
      console.warn("[GET /api/settlements] DB fallback notice:", err?.message);
      return { status: 200, body: { settlements: [] } };
    }
  }
  if (method === "POST" && ["/api/settlements/advance", "/api/settlements/batch-approve"].includes(pathname)) {
    return { status: 410, body: { error: "Use Treasury approvals to release funds through the wallet ledger" } };
  }
  if (method === "POST" && pathname === "/api/settlements/sweep") {
    return {
      status: 410,
      body: { success: false, error: "Legacy payout sweep is disabled. Use wallet-backed settlement approvals." }
    };
  }
  if (method === "GET" && pathname === "/api/settlements/schedule") {
    try {
      const schedule = await getScheduleStatus();
      return { status: 200, body: { schedule } };
    } catch (err) {
      return {
        status: 500,
        body: { error: err?.message || "Failed to get schedule status" }
      };
    }
  }
  if (method === "POST" && pathname === "/api/settlements/schedule/configure") {
    try {
      const { autoSweepEnabled, disbursementCycle } = body;
      await prisma.masterPricingConfig.upsert({
        where: { id: 1 },
        update: {
          ...autoSweepEnabled !== void 0 ? { autoSweepEnabled } : {},
          ...disbursementCycle ? { disbursementCycle } : {},
          updatedAt: /* @__PURE__ */ new Date()
        },
        create: {
          id: 1,
          autoSweepEnabled: autoSweepEnabled ?? true,
          disbursementCycle: disbursementCycle || "CONTINUOUS_T_PLUS_ONE"
        }
      });
      if (autoSweepEnabled !== void 0 || disbursementCycle) {
        updateCachedPricingConfig({
          ...autoSweepEnabled !== void 0 ? { autoSweepEnabled } : {},
          ...disbursementCycle ? { disbursementCycle } : {}
        });
      }
      const schedule = await getScheduleStatus();
      return { status: 200, body: { success: true, schedule } };
    } catch (err) {
      return {
        status: 500,
        body: { error: err?.message || "Failed to update schedule config" }
      };
    }
  }
  if (method === "GET" && pathname === "/api/gosalas") {
    try {
      const dbGosalas = await prisma.gosala.findMany({
        where: { isActive: true },
        include: {
          animals: true,
          managers: {
            where: { status: "Active", user: { isActive: true } },
            include: { user: { select: { id: true, name: true, phone: true, email: true } } }
          }
        },
        orderBy: { createdAt: "asc" }
      });
      const formatted = dbGosalas.map((g) => {
        const meta = g.metadata && typeof g.metadata === "object" ? sanitizeGosalaMeta(g.metadata) : getGosalaMeta(g.id, g.name);
        const lat = g.latitude !== null && g.latitude !== void 0 ? Number(g.latitude) : meta.lat !== void 0 ? Number(meta.lat) : g.lat !== void 0 ? Number(g.lat) : void 0;
        const lng = g.longitude !== null && g.longitude !== void 0 ? Number(g.longitude) : meta.lng !== void 0 ? Number(meta.lng) : g.lng !== void 0 ? Number(g.lng) : void 0;
        const assignedMgrs = (g.managers || []).map((m) => ({
          id: m.user.id.startsWith("MGR-") ? m.user.id : `MGR-${m.user.id.slice(0, 4)}`,
          rawUserId: m.user.id,
          name: m.user.name,
          phone: m.user.phone,
          email: m.user.email
        }));
        const activeMgrId = meta.managerId || "";
        const activeMgrName = (meta.managerName || "").toLowerCase();
        const isUnderAdminCustody = Boolean(
          meta.isActingManager || meta.actAsManagerMyself || activeMgrName.includes("none") || activeMgrName.includes("admin custody") || activeMgrName.includes("acting custodian")
        );
        const filteredAssignedMgrs = isUnderAdminCustody ? [] : activeMgrId && !activeMgrId.startsWith("USER-") ? assignedMgrs.filter(
          (m) => m.id === activeMgrId || m.rawUserId === activeMgrId || activeMgrId.includes(m.rawUserId) || m.id.includes(activeMgrId)
        ) : activeMgrName && !activeMgrName.includes("none") && !activeMgrName.includes("acting") ? assignedMgrs.filter((m) => m.name.toLowerCase() === activeMgrName) : assignedMgrs;
        const primaryAssigned = filteredAssignedMgrs[0] || (isUnderAdminCustody ? void 0 : assignedMgrs[0]);
        const govRole = meta.governingAdminRole || (g.adminId?.startsWith("USER-SA") ? "super_admin" : "admin");
        const govName = g.adminName || meta.governingAdminName || (govRole === "super_admin" ? "Super Admin" : "Operations Admin");
        const govEmail = g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "";
        return {
          ...meta,
          ...g,
          metadata: meta,
          id: g.id,
          name: g.name,
          baseCowPrice: g.baseCowPrice ?? meta.baseCowPrice ?? 3500,
          baseBullPrice: g.baseBullPrice ?? meta.baseBullPrice ?? 4e3,
          baseCalfPrice: g.baseCalfPrice ?? meta.baseCalfPrice ?? 2500,
          baseBuffaloPrice: g.baseBuffaloPrice ?? meta.baseBuffaloPrice ?? 3800,
          basePairPrice: g.basePairPrice ?? meta.basePairPrice ?? 4800,
          partnershipTier: g.partnershipTier ?? meta.partnershipTier ?? "STANDARD",
          commissionType: isFixedCommission(g.commissionType ?? meta.commissionType) ? "fixed" : "percentage",
          commissionValue: g.commissionValue !== null && g.commissionValue !== void 0 ? Number(g.commissionValue) : meta.commissionValue !== null && meta.commissionValue !== void 0 ? Number(meta.commissionValue) : meta.customCommissionPct !== null && meta.customCommissionPct !== void 0 ? Number(meta.customCommissionPct) : void 0,
          customCommissionFlat: isFixedCommission(g.commissionType ?? meta.commissionType) ? g.commissionValue ?? meta.customCommissionFlat ?? 400 : void 0,
          customCommissionPct: isFixedCommission(g.commissionType ?? meta.commissionType) ? void 0 : g.commissionValue !== null && g.commissionValue !== void 0 ? Number(g.commissionValue) : meta.customCommissionPct !== null && meta.customCommissionPct !== void 0 ? Number(meta.customCommissionPct) : void 0,
          taxTreatment: g.taxTreatment ?? meta.taxTreatment ?? "STANDARD_GST",
          customTaxPct: g.customTaxPct ?? meta.customTaxPct,
          bufferMinutes: g.bufferMinutes ?? meta.bufferMinutes ?? 30,
          partnershipNotes: g.partnershipNotes ?? meta.partnershipNotes ?? "",
          status: meta.status || (g.isActive ? "Active" : "Maintenance"),
          region: g.region,
          address: g.address,
          contactPhone: g.contactPhone,
          contactEmail: g.contactEmail,
          latitude: lat,
          longitude: lng,
          lat,
          lng,
          assignedManagers: filteredAssignedMgrs,
          managerName: isUnderAdminCustody ? meta.managerName || "None (Admin Custody)" : meta.managerName || primaryAssigned?.name || "None (Admin Acting)",
          managerId: isUnderAdminCustody ? "" : meta.managerId || primaryAssigned?.id || "",
          caretaker: meta.caretaker || primaryAssigned?.name || "Caretaker In-Charge",
          governingAdminRole: govRole,
          governingAdminName: govName,
          governingAdminEmail: govEmail,
          adminId: g.adminId || meta.adminId || (govRole === "super_admin" ? "USER-SA-001" : ""),
          adminName: g.adminName || meta.adminName || govName,
          adminEmail: govEmail,
          items: Array.isArray(meta.items) ? meta.items : Array.isArray(g.items) ? g.items : void 0
        };
      });
      let scopedGosalas = formatted;
      if (authUser?.role === "manager") {
        const mgrUserId = authUser.userId || "";
        const mgrEmail = (authUser.email || "").toLowerCase().trim();
        const mgrName = (authUser.name || "").toLowerCase().trim();
        scopedGosalas = formatted.filter((g) => {
          if (g.isActingManager || g.actAsManagerMyself) return false;
          const mgrMatch = g.assignedManagers?.some(
            (m) => m.rawUserId && m.rawUserId === mgrUserId || m.id && m.id === mgrUserId || m.email && m.email.toLowerCase().trim() === mgrEmail
          );
          const metaMatch = Boolean(
            g.managerId && (g.managerId === mgrUserId || g.managerId === `MGR-${mgrUserId.slice(0, 4)}`) || g.managerName && mgrName && g.managerName.toLowerCase().trim() === mgrName
          );
          const idMatch = Boolean(authUser.gosalaIds?.includes(g.id));
          const nameMatch = Boolean(authUser.gosalaNames?.some(
            (gn) => g.name.trim().toLowerCase() === gn.trim().toLowerCase()
          ));
          return mgrMatch || metaMatch || idMatch || nameMatch;
        });
      } else if (authUser?.role === "admin") {
        const allowedIds = new Set(authUser.gosalaIds || []);
        const allowedNames = new Set((authUser.gosalaNames || []).map((name) => name.trim().toLowerCase()));
        const userEmail = (authUser.email || "").trim().toLowerCase();
        const userId = (authUser.userId || "").trim().toLowerCase();
        scopedGosalas = formatted.filter((g) => {
          const gGovEmail = String(g.governingAdminEmail || g.adminEmail || "").trim().toLowerCase();
          const gAdminId = String(g.adminId || "").trim().toLowerCase();
          if (gAdminId) return gAdminId === userId;
          if (gGovEmail) return gGovEmail === userEmail;
          const idMatch = allowedIds.has(g.id);
          const nameMatch = allowedNames.has(String(g.name).trim().toLowerCase());
          return idMatch || nameMatch;
        });
      } else if (authUser?.role === "super_admin") {
        scopedGosalas = formatted;
      }
      return { status: 200, body: { ok: true, gosalas: scopedGosalas } };
    } catch (err) {
      console.warn("Error fetching gosalas from database:", err?.message);
      return { status: 200, body: { ok: true, gosalas: [] } };
    }
  }
  if (method === "POST" && pathname === "/api/gosalas") {
    if (!authUser || !["super_admin", "admin"].includes(authUser.role)) {
      return { status: 403, body: { ok: false, error: "Only platform administrators can register new Gaushalas" } };
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const region = typeof body.region === "string" ? body.region.trim() : "";
    const address = typeof body.address === "string" ? body.address.trim() : "";
    if (!name || !region || !address) return { status: 400, body: { error: "Name, region, and address are required" } };
    const newManager = body.newManager?.name ? body.newManager : null;
    if (newManager && String(newManager.password || "").trim().length < 8) {
      return { status: 400, body: { error: "A new manager needs a password of at least 8 characters" } };
    }
    const requestedAdmin = authUser.role === "super_admin" ? body.adminId || body.governingAdminEmail : null;
    const portfolio = authUser.role === "admin" ? await gosalasFor(authUser) : null;
    try {
      const managerUniqueId = newManager ? await generateGuaranteedUniqueId("GOSALA_MANAGER", String(newManager.phone || "")) : void 0;
      const gosala = await runLedgerTx(async (tx) => {
        const admin = requestedAdmin && !["USER-SA-001", "USER-SA-SUPERADMIN", authUser.email].includes(requestedAdmin) ? await tx.user.findFirst({
          where: {
            isActive: true,
            role: { in: ["OPERATIONS_ADMIN", "SUPER_ADMIN"] },
            OR: [{ id: requestedAdmin }, { email: { equals: requestedAdmin, mode: "insensitive" } }]
          }
        }) : await tx.user.findUnique({ where: { id: authUser.userId } });
        if (!admin?.isActive || !["OPERATIONS_ADMIN", "SUPER_ADMIN"].includes(admin.role)) {
          throw new LedgerError("Choose an active governing administrator", "INVALID");
        }
        const acting = !newManager && Boolean(body.isActingManager ?? body.actAsManagerMyself ?? !body.managerId);
        let manager = null;
        if (newManager) {
          const email = String(newManager.email || "").trim().toLowerCase();
          if (!email) throw new LedgerError("A manager email is required", "INVALID");
          manager = await tx.user.create({
            data: {
              email,
              name: String(newManager.name).trim(),
              phone: String(newManager.phone || "").trim(),
              role: "GOSALA_MANAGER",
              uniqueId: managerUniqueId,
              password: hashPassword(String(newManager.password).trim())
            }
          });
        } else if (body.managerId && !acting) {
          const managerKey = String(body.managerId);
          const managers = await tx.user.findMany({
            where: { role: "GOSALA_MANAGER", isActive: true, OR: [
              { id: managerKey },
              { uniqueId: managerKey },
              ...managerKey.startsWith("MGR-") ? [{ id: { startsWith: managerKey.slice(4) } }] : []
            ] },
            include: { managerAssignments: true },
            take: 2
          });
          if (managers.length !== 1) throw new LedgerError("Choose one active manager by ID", "INVALID");
          if (portfolio && managers[0].managerAssignments.some((row) => !portfolio.some((g) => g.id === row.gosalaId))) {
            throw new LedgerError("The manager is assigned outside your portfolio", "CONFLICT");
          }
          manager = managers[0];
        }
        const metadata = {
          ...sanitizeGosalaMeta(body),
          adminId: admin.id,
          adminName: admin.name,
          governingAdminName: admin.name,
          governingAdminEmail: admin.email,
          governingAdminRole: admin.role === "SUPER_ADMIN" ? "super_admin" : "admin",
          isActingManager: acting,
          actAsManagerMyself: acting,
          managerId: acting ? admin.id : manager?.id ?? "",
          managerName: acting ? `${admin.name} (Acting Manager)` : manager?.name ?? ""
        };
        const created = await tx.gosala.create({
          data: {
            name,
            region,
            address,
            contactPhone: typeof body.contactPhone === "string" ? body.contactPhone : "",
            contactEmail: typeof body.email === "string" ? body.email : typeof body.contactEmail === "string" ? body.contactEmail : "",
            latitude: body.latitude ?? body.lat ?? null,
            longitude: body.longitude ?? body.lng ?? null,
            adminId: admin.id,
            adminEmail: admin.email,
            adminName: admin.name,
            metadata
          }
        });
        if (manager) {
          await tx.gosalaManagerAssignment.create({ data: { gosalaId: created.id, userId: manager.id, region } });
        }
        return { ...metadata, ...created, lat: created.latitude, lng: created.longitude };
      });
      wsHub.broadcastToChannel("channel:gosalas", "GOSALA_REGISTERED", { gosalaId: gosala.id });
      return { status: 201, body: { ok: true, gosala } };
    } catch (err) {
      if (err?.code === "P2002") return { status: 409, body: { error: "This Gaushala name or manager email is already registered" } };
      if (err instanceof LedgerError) return { status: err.code === "CONFLICT" ? 409 : 400, body: { error: err.message } };
      console.error("[gosalas] Registration failed", err);
      return { status: 503, body: { error: "Gaushala registration could not be saved" } };
    }
  }
  const putGosalaMatch = pathname.match(/^\/api\/gosalas\/([^/]+)$/);
  if (method === "PUT" && putGosalaMatch) {
    if (!authUser || !["super_admin", "admin", "manager"].includes(authUser.role)) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to modify sanctuary records" } };
    }
    const rawId = putGosalaMatch[1];
    const decodedId = decodeURIComponent(rawId);
    if (body.items !== void 0 && (!Array.isArray(body.items) || body.items.length > 100 || body.items.some((item) => !item || typeof item.id !== "string" || !item.id.trim() || typeof item.name !== "string" || !item.name.trim() || !Number.isInteger(item.price) || item.price < 0 || !Number.isInteger(item.maxQty) || item.maxQty < 1 || item.maxQty > 100 || typeof item.inStock !== "boolean") || new Set(body.items.map((item) => item.id)).size !== body.items.length)) {
      return { status: 400, body: { error: "Each offering needs a unique ID, name, price, stock setting and quantity limit" } };
    }
    if (authUser.role !== "super_admin") {
      for (const key of [
        "commissionType",
        "commissionValue",
        "customCommissionPct",
        "customCommissionFlat",
        "managerSharePct",
        "partnershipTier",
        "taxTreatment",
        "customTaxPct",
        "partnershipNotes",
        "baseCowPrice",
        "baseBullPrice",
        "baseCalfPrice",
        "baseBuffaloPrice",
        "basePairPrice",
        "discountPct"
      ]) {
        delete body[key];
      }
    }
    if (authUser.role === "manager") {
      for (const key of ["managerId", "managerName", "actAsManagerMyself", "isActingManager", "newManager"]) {
        delete body[key];
      }
    }
    if (body.newManager?.name && String(body.newManager.password || "").trim().length < 8) {
      return { status: 400, body: { error: "A new manager needs an initial password of at least 8 characters" } };
    }
    try {
      let existing = await prisma.gosala.findFirst({
        where: {
          OR: [{ id: rawId }, { id: decodedId }, { name: { equals: decodedId, mode: "insensitive" } }]
        }
      });
      if (!existing && body?.name && authUser.role === "super_admin") {
        existing = await prisma.gosala.create({
          data: {
            name: String(body.name).trim(),
            region: String(body.region || "Cyberabad / Gachibowli").trim(),
            address: String(body.address || "Heritage Corridor").trim(),
            contactPhone: body.contactPhone || "+91 98000 00000",
            contactEmail: body.email || body.contactEmail || "trust@gomaa.in",
            isActive: true
          }
        });
      }
      if (!existing) {
        return { status: 404, body: { error: "Gaushala not found" } };
      }
      const currentMeta = existing.metadata && typeof existing.metadata === "object" ? sanitizeGosalaMeta(existing.metadata) : getGosalaMeta(existing.id, existing.name);
      if (authUser.role === "admin") {
        const allowedIds = new Set(authUser.gosalaIds || []);
        const allowedNames = new Set((authUser.gosalaNames || []).map((n) => n.trim().toLowerCase()));
        const userEmail = (authUser.email || "").trim().toLowerCase();
        const userId = (authUser.userId || "").trim().toLowerCase();
        const existingName = (existing.name || "").trim().toLowerCase();
        const existingAdminEmail = (existing.adminEmail || "").trim().toLowerCase();
        const existingAdminId = (existing.adminId || "").trim().toLowerCase();
        const isOwner = existingAdminId ? existingAdminId === userId : existingAdminEmail ? existingAdminEmail === userEmail : allowedIds.has(existing.id) || allowedNames.has(existingName);
        if (!isOwner) {
          return { status: 403, body: { ok: false, error: "Cross-tenant violation: Gaushala outside your operational portfolio" } };
        }
      }
      if (authUser.role === "manager") {
        const allowedIds = new Set(authUser.gosalaIds || []);
        const allowedNames = new Set((authUser.gosalaNames || []).map((n) => n.trim().toLowerCase()));
        const existingName = (existing.name || "").trim().toLowerCase();
        const userId = (authUser.userId || "").trim().toLowerCase();
        const userEmail = (authUser.email || "").trim().toLowerCase();
        const hasDbAssignment = Boolean(await prisma.gosalaManagerAssignment.findFirst({
          where: {
            gosalaId: existing.id,
            userId: authUser.userId
          }
        }));
        const isAssigned = allowedIds.has(existing.id) || allowedNames.has(existingName) || hasDbAssignment || Boolean(
          currentMeta.managerId && (currentMeta.managerId.toLowerCase() === userId || currentMeta.managerId.toLowerCase() === `mgr-${userId.slice(0, 4)}`) || currentMeta.managerName && authUser.name && currentMeta.managerName.toLowerCase().trim() === authUser.name.toLowerCase().trim()
        );
        if (!isAssigned) {
          return { status: 403, body: { ok: false, error: "Gaushala outside your custodian assignment" } };
        }
      }
      const commissionType = body.commissionType === void 0 ? existing.commissionType : String(body.commissionType).toLowerCase();
      const fixedCommission = isFixedCommission(commissionType);
      const commissionInput = body.commissionValue ?? body.customCommissionPct ?? body.customCommissionFlat;
      const parsedCommValue = commissionInput === void 0 ? void 0 : Number(commissionInput);
      if (parsedCommValue !== void 0 && (!Number.isFinite(parsedCommValue) || parsedCommValue < 0 || (fixedCommission ? !Number.isSafeInteger(parsedCommValue) || parsedCommValue > 2147483647 : parsedCommValue > 100))) {
        return { status: 400, body: { error: fixedCommission ? "Enter a nonnegative whole-rupee commission" : "Commission percentage must be between 0% and 100%" } };
      }
      if (body.commissionType !== void 0 && !["percentage", "fixed", "fixed_per_booking", "hybrid"].includes(commissionType)) {
        return { status: 400, body: { error: "Invalid commission type" } };
      }
      if (parsedCommValue !== void 0 || body.commissionType !== void 0) {
        const policy = await getManagerBpFor(existing.id);
        try {
          await validateManagerBp(policy.managerBp, {
            commissionType: fixedCommission ? "fixed" : "percentage",
            commissionValue: parsedCommValue ?? existing.commissionValue
          });
        } catch (err) {
          if (err instanceof LedgerError) return { status: 400, body: { error: err.message } };
          throw err;
        }
      }
      const {
        name,
        region,
        address,
        contactPhone,
        email,
        contactEmail,
        latitude,
        longitude,
        lat,
        lng,
        ...restMeta
      } = body;
      const finalLat = latitude !== void 0 ? Number(latitude) : lat !== void 0 ? Number(lat) : void 0;
      const finalLng = longitude !== void 0 ? Number(longitude) : lng !== void 0 ? Number(lng) : void 0;
      const isSuper = authUser?.role === "super_admin";
      let effectiveAdminName = existing.adminName || currentMeta.governingAdminName || "Operations Admin";
      let effectiveAdminEmail = existing.adminEmail || currentMeta.governingAdminEmail || "";
      let effectiveAdminRole = currentMeta.governingAdminRole || "admin";
      let effectiveAdminId = existing.adminId || currentMeta.adminId || "";
      if (isSuper) {
        const reqAdminId = body.adminId || restMeta.adminId;
        const reqAdminEmail = body.adminEmail || restMeta.adminEmail || body.governingAdminEmail || restMeta.governingAdminEmail;
        const reqAdminName = body.adminName || restMeta.adminName || body.governingAdminName || restMeta.governingAdminName;
        if (reqAdminId === "USER-SA-001" || reqAdminId === "USER-SA-SUPERADMIN" || reqAdminEmail === "superadmin@gomaa.in") {
          effectiveAdminId = authUser.userId;
          effectiveAdminEmail = authUser.email;
          effectiveAdminName = authUser.name;
          effectiveAdminRole = "super_admin";
        } else if (reqAdminId || reqAdminEmail) {
          const targetUser = await prisma.user.findFirst({
            where: {
              OR: [
                ...reqAdminId ? [{ id: reqAdminId }] : [],
                ...reqAdminEmail ? [{ email: reqAdminEmail }] : []
              ]
            }
          });
          if (targetUser) {
            effectiveAdminId = targetUser.id;
            effectiveAdminEmail = targetUser.email;
            effectiveAdminName = targetUser.name;
            effectiveAdminRole = targetUser.role === "SUPER_ADMIN" ? "super_admin" : "admin";
          } else {
            if (reqAdminId) effectiveAdminId = reqAdminId;
            if (reqAdminEmail) effectiveAdminEmail = reqAdminEmail;
            if (reqAdminName) effectiveAdminName = reqAdminName;
          }
        }
      }
      const metaPatch = {
        ...currentMeta,
        ...sanitizeGosalaMeta(restMeta),
        ...finalLat !== void 0 ? { lat: finalLat } : {},
        ...finalLng !== void 0 ? { lng: finalLng } : {},
        governingAdminName: effectiveAdminName,
        governingAdminEmail: effectiveAdminEmail,
        governingAdminRole: effectiveAdminRole,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        adminId: effectiveAdminId
      };
      const callerAdminName = authUser?.name || "Admin";
      const callerAdminId = authUser?.userId || "USER-SA-001";
      const isActing = body.actAsManagerMyself !== void 0 ? Boolean(body.actAsManagerMyself) : body.isActingManager !== void 0 ? Boolean(body.isActingManager) : void 0;
      if (isActing === true) {
        metaPatch.isActingManager = true;
        metaPatch.managerName = `${callerAdminName} (Acting Manager)`;
        metaPatch.managerId = callerAdminId;
        metaPatch.caretaker = `${callerAdminName} (Acting Custodian)`;
        try {
          await prisma.gosalaManagerAssignment.deleteMany({ where: { gosalaId: existing.id } });
        } catch {
        }
      } else if (isActing === false && restMeta.managerName) {
        metaPatch.isActingManager = false;
      }
      if (isActing !== true) {
        try {
          let mgrUser = null;
          if (body.newManager && body.newManager.name) {
            const nm = body.newManager;
            const mgrEmail = nm.email?.trim() || `${nm.name.toLowerCase().replace(/[^a-z0-9]/g, ".")}@gomaa.in`;
            mgrUser = await prisma.user.findFirst({ where: { email: mgrEmail } });
            if (!mgrUser) {
              const rawPw = String(nm.password).trim();
              mgrUser = await prisma.user.create({
                data: {
                  name: nm.name.trim(),
                  phone: nm.phone?.trim() || "+91 98200 00000",
                  email: mgrEmail,
                  role: "GOSALA_MANAGER",
                  password: hashPassword(rawPw),
                  isActive: true
                }
              });
              await getOrCreateWallet(mgrUser.id);
            }
          }
          if (!mgrUser && authUser.role !== "manager" && (restMeta.managerId || restMeta.managerName || restMeta.caretaker)) {
            const mgrKey = restMeta.managerId || restMeta.managerName || restMeta.caretaker;
            const cleanMgrKey = typeof mgrKey === "string" && mgrKey.startsWith("MGR-") ? mgrKey.replace(/^MGR-/, "") : mgrKey;
            mgrUser = await prisma.user.findFirst({
              where: {
                OR: [
                  { id: mgrKey },
                  { id: cleanMgrKey },
                  { id: { startsWith: cleanMgrKey } },
                  { name: { equals: restMeta.managerName || restMeta.caretaker, mode: "insensitive" } },
                  { email: mgrKey }
                ]
              }
            });
          }
          if (mgrUser) {
            metaPatch.managerId = mgrUser.id;
            metaPatch.managerName = mgrUser.name;
            if (!metaPatch.caretaker || metaPatch.caretaker.includes("Acting")) {
              metaPatch.caretaker = mgrUser.name;
            }
            if (body.exclusiveManager && isSuper) {
              await prisma.gosalaManagerAssignment.deleteMany({
                where: {
                  userId: mgrUser.id,
                  NOT: { gosalaId: existing.id }
                }
              });
            }
            await prisma.gosalaManagerAssignment.deleteMany({
              where: {
                gosalaId: existing.id,
                NOT: { userId: mgrUser.id }
              }
            });
            await prisma.gosalaManagerAssignment.upsert({
              where: {
                userId_gosalaId: {
                  userId: mgrUser.id,
                  gosalaId: existing.id
                }
              },
              create: {
                userId: mgrUser.id,
                gosalaId: existing.id,
                region: region ? region.trim() : existing.region,
                status: "Active"
              },
              update: {
                status: "Active"
              }
            });
          }
        } catch (e) {
          console.warn("Could not sync manager assignment in PUT gosalas:", e);
        }
      }
      const updated = await runLedgerTx(async (tx) => {
        const row = await tx.gosala.update({
          where: { id: existing.id },
          data: {
            name: name ? name.trim() : void 0,
            region: region ? region.trim() : void 0,
            address: address ? address.trim() : void 0,
            contactPhone: contactPhone || void 0,
            contactEmail: email || contactEmail || void 0,
            latitude: finalLat,
            longitude: finalLng,
            // Persist Sanctuary Category Base Rates to dedicated PostgreSQL columns
            baseCowPrice: body.baseCowPrice !== void 0 ? Number(body.baseCowPrice) : void 0,
            baseBullPrice: body.baseBullPrice !== void 0 ? Number(body.baseBullPrice) : void 0,
            baseCalfPrice: body.baseCalfPrice !== void 0 ? Number(body.baseCalfPrice) : void 0,
            baseBuffaloPrice: body.baseBuffaloPrice !== void 0 ? Number(body.baseBuffaloPrice) : void 0,
            basePairPrice: body.basePairPrice !== void 0 ? Number(body.basePairPrice) : void 0,
            // Persist Sanctuary Economics, Commission & Tax Settings
            partnershipTier: body.partnershipTier !== void 0 ? String(body.partnershipTier) : void 0,
            commissionType: body.commissionType !== void 0 ? fixedCommission ? "FIXED_PER_BOOKING" : "PERCENTAGE" : void 0,
            commissionValue: parsedCommValue,
            taxTreatment: body.taxTreatment !== void 0 ? String(body.taxTreatment) : void 0,
            customTaxPct: body.customTaxPct !== void 0 ? Number(body.customTaxPct) : void 0,
            bufferMinutes: body.bufferMinutes !== void 0 ? Number(body.bufferMinutes) : void 0,
            partnershipNotes: body.partnershipNotes !== void 0 ? String(body.partnershipNotes) : void 0,
            metadata: metaPatch,
            // ATOMICALLY PERSIST TO POSTGRESQL!
            adminId: effectiveAdminId,
            adminEmail: effectiveAdminEmail,
            adminName: effectiveAdminName
          }
        });
        const categoryRates = [
          ["COW", body.baseCowPrice],
          ["CALF", body.baseCalfPrice],
          ["BULL", body.baseBullPrice],
          ["BUFFALO", body.baseBuffaloPrice],
          ["COW_AND_CALF", body.basePairPrice]
        ];
        for (const [type, value] of categoryRates) {
          if (value !== void 0) {
            const price = Number(value);
            if (!Number.isInteger(price) || price < 1) throw new LedgerError("Animal prices must be positive whole rupees", "INVALID");
            await tx.animal.updateMany({ where: { gosalaId: row.id, type }, data: { price } });
          }
        }
        if (row.name !== existing.name) {
          await tx.booking.updateMany({
            where: { gosalaId: row.id, status: { notIn: ["COMPLETED", "CANCELLED", "REJECTED"] } },
            data: { gosalaName: row.name }
          });
        }
        return row;
      });
      const mergedUpdated = {
        ...updated,
        ...metaPatch,
        id: updated.id,
        name: updated.name,
        region: updated.region,
        address: updated.address,
        contactPhone: updated.contactPhone,
        contactEmail: updated.contactEmail,
        lat: updated.latitude !== null && updated.latitude !== void 0 ? Number(updated.latitude) : metaPatch.lat,
        lng: updated.longitude !== null && updated.longitude !== void 0 ? Number(updated.longitude) : metaPatch.lng,
        latitude: updated.latitude,
        longitude: updated.longitude,
        commissionType: fixedCommission ? "fixed" : "percentage",
        customCommissionPct: fixedCommission ? void 0 : updated.commissionValue ?? void 0,
        customCommissionFlat: fixedCommission ? updated.commissionValue ?? 400 : void 0,
        commissionValue: parsedCommValue !== void 0 ? parsedCommValue : updated.commissionValue !== null ? Number(updated.commissionValue) : void 0,
        items: Array.isArray(metaPatch.items) ? metaPatch.items : void 0
      };
      return { status: 200, body: { ok: true, gosala: mergedUpdated } };
    } catch (err) {
      if (err instanceof LedgerError) return { status: 400, body: { error: err.message } };
      if (err?.code === "P2002") return { status: 409, body: { error: "That Gaushala name is already registered" } };
      return { status: 503, body: { error: "Failed to update Gaushala" } };
    }
  }
  const patchGosalaAdminMatch = pathname.match(/^\/api\/gosalas\/([^/]+)\/admin$/);
  if ((method === "PATCH" || method === "POST") && patchGosalaAdminMatch) {
    if (!authUser || authUser.role !== "super_admin") {
      return {
        status: 403,
        body: { ok: false, error: "Only Super Admin can reassign a Gaushala's governing Operational Admin" }
      };
    }
    const rawId = patchGosalaAdminMatch[1];
    const decodedId = decodeURIComponent(rawId);
    try {
      const existing = await prisma.gosala.findFirst({
        where: {
          OR: [
            { id: rawId },
            { id: decodedId },
            { name: decodedId },
            { name: { equals: decodedId, mode: "insensitive" } }
          ]
        }
      });
      if (!existing) {
        return { status: 404, body: { ok: false, error: "Gaushala not found" } };
      }
      const { adminId, adminEmail, adminName } = body;
      if (!adminId && !adminEmail) {
        return { status: 400, body: { ok: false, error: "Target adminId or adminEmail is required" } };
      }
      let newAdminId = adminId;
      let newAdminEmail = adminEmail;
      let newAdminName = adminName;
      let newAdminRole = "admin";
      if (adminId === "USER-SA-001" || adminId === "USER-SA-SUPERADMIN" || adminEmail === "superadmin@gomaa.in") {
        newAdminId = "USER-SA-001";
        newAdminEmail = "superadmin@gomaa.in";
        newAdminName = "Super Admin";
        newAdminRole = "super_admin";
      } else {
        const targetUser = await prisma.user.findFirst({
          where: {
            OR: [
              ...adminId ? [{ id: adminId }] : [],
              ...adminEmail ? [{ email: adminEmail }] : []
            ]
          }
        });
        if (targetUser) {
          newAdminId = targetUser.id;
          newAdminEmail = targetUser.email;
          newAdminName = targetUser.name;
          newAdminRole = targetUser.role === "SUPER_ADMIN" ? "super_admin" : "admin";
        }
      }
      const currentMeta = existing.metadata && typeof existing.metadata === "object" ? { ...existing.metadata } : getGosalaMeta(existing.id, existing.name);
      const metaPatch = {
        ...currentMeta,
        adminId: newAdminId,
        adminEmail: newAdminEmail,
        adminName: newAdminName,
        governingAdminEmail: newAdminEmail,
        governingAdminName: newAdminName,
        governingAdminRole: newAdminRole
      };
      const updated = await prisma.gosala.update({
        where: { id: existing.id },
        data: {
          adminId: newAdminId,
          adminEmail: newAdminEmail,
          adminName: newAdminName,
          metadata: metaPatch
        }
      });
      saveGosalaMeta(updated.id, updated.name, metaPatch);
      return {
        status: 200,
        body: {
          ok: true,
          gosala: { ...updated, ...metaPatch },
          message: `Gaushala '${existing.name}' successfully assigned to Operational Admin '${newAdminName || newAdminEmail}'`
        }
      };
    } catch (err) {
      console.error("[PATCH /api/gosalas/:id/admin] Error:", err?.message);
      return { status: 500, body: { ok: false, error: err?.message || "Failed to reassign Gaushala" } };
    }
  }
  if (method === "DELETE" && putGosalaMatch) {
    if (!authUser || authUser.role !== "super_admin") {
      return { status: 403, body: { ok: false, error: "Only Super Admin Captain can decommission a Gaushala sanctuary" } };
    }
    const id = putGosalaMatch[1];
    try {
      const existing = await prisma.gosala.findFirst({
        where: { OR: [{ id }, { name: decodeURIComponent(id) }] }
      });
      if (!existing) {
        return { status: 404, body: { error: "Gaushala not found" } };
      }
      await prisma.gosala.delete({
        where: { id: existing.id }
      });
      deleteGosalaMeta(existing.id, existing.name);
      return { status: 200, body: { ok: true, deleted: existing.id } };
    } catch (err) {
      if (err?.code === "P2003") {
        return { status: 409, body: { error: "Gaushala has booking history and cannot be deleted" } };
      }
      return { status: 500, body: { error: "Failed to delete Gaushala" } };
    }
  }
  const herdMatch = pathname.match(/^\/api\/animals(?:\/([^/]+)(?:\/(status|verify))?)?$/);
  if (herdMatch) {
    const [, rawKey, operation] = herdMatch;
    const staff = authUser && ["super_admin", "admin", "manager"].includes(authUser.role);
    if (method !== "GET" && !staff) return { status: 403, body: { error: "Herd changes require a staff account" } };
    const portfolio = staff && authUser.role !== "super_admin" ? await gosalasFor(authUser) : null;
    const scope = portfolio ? { gosalaId: { in: portfolio.map((g) => g.id) } } : {};
    try {
      if (method === "GET" && !rawKey) {
        const shelter = query.get("gosala") || query.get("shelter");
        const rows = await prisma.animal.findMany({
          where: {
            ...scope,
            gosala: {
              isActive: true,
              ...shelter && shelter.toLowerCase() !== "all" ? { OR: [{ id: shelter }, { name: { equals: shelter, mode: "insensitive" } }] } : {}
            },
            ...!staff ? { isActive: true } : {}
          },
          include: { gosala: true },
          orderBy: { createdAt: "asc" }
        });
        const animals = rows.filter((row) => !metadataObject(row.metadata).removedAt).map(serializeAnimal);
        return { status: 200, body: { ok: true, animals } };
      }
      const raw = body.animal && typeof body.animal === "object" ? body.animal : body;
      const details = animalMetadata(raw);
      for (const [key, min, max] of [["maxDailyTrips", 1, 24], ["cooldownMinutes", 0, 1440], ["maxRadiusKm", 1, 500]]) {
        if (details[key] !== void 0 && (!Number.isInteger(details[key]) || Number(details[key]) < min || Number(details[key]) > max)) {
          return { status: 400, body: { error: `Enter a valid ${key}` } };
        }
      }
      if (method === "POST" && !rawKey) {
        const name = typeof raw.name === "string" ? raw.name.trim() : "";
        const type = animalType(raw.type ?? "Cow");
        if (!name || !type || raw.price !== void 0 && (!Number.isInteger(raw.price) || raw.price < 1)) {
          return { status: 400, body: { error: "A name, supported animal type and valid price are required" } };
        }
        const gosalaKey = String(raw.gosalaId || raw.gosala || "").trim();
        const gosala = await prisma.gosala.findFirst({
          where: { isActive: true, OR: [{ id: gosalaKey }, { name: { equals: gosalaKey, mode: "insensitive" } }] },
          select: { id: true }
        });
        if (!gosala) return { status: 404, body: { error: "Choose an existing Gaushala" } };
        if (portfolio && !portfolio.some((g) => g.id === gosala.id)) {
          return { status: 403, body: { error: "Gaushala is outside your portfolio" } };
        }
        const isActive = authUser?.role === "super_admin";
        const registered = await prisma.animal.create({
          data: {
            gosalaId: gosala.id,
            name,
            type,
            isActive,
            breed: typeof raw.breed === "string" ? raw.breed : void 0,
            ageYears: Number.isInteger(raw.ageYears) && raw.ageYears >= 0 ? raw.ageYears : void 0,
            price: raw.price,
            healthStatus: isActive ? "HEALTHY" : "RESTING",
            metadata: {
              ...details,
              status: isActive ? "Available" : "Under Audit",
              approvalStatus: isActive ? "APPROVED" : "PENDING_SUPER_ADMIN",
              submittedByRole: authUser?.role,
              submittedByName: authUser?.name
            }
          },
          include: { gosala: true }
        });
        const animal2 = serializeAnimal(registered);
        wsHub.broadcastToChannel("channel:animals", "ANIMAL_REGISTERED", { animalId: animal2.id });
        return { status: 201, body: { ok: true, animal: animal2 } };
      }
      if (!rawKey || method === "GET") return { status: 404, body: { error: "Herd endpoint not found" } };
      const { animal: existing, ambiguous } = await findAnimal(decodeURIComponent(rawKey), scope);
      if (ambiguous) return { status: 409, body: { error: "Multiple animals share that name. Select a Gaushala or use the animal ID." } };
      if (!existing || metadataObject(existing.metadata).removedAt) return { status: 404, body: { error: "Animal not found in your portfolio" } };
      const current = metadataObject(existing.metadata);
      const patch = {};
      if (method === "POST" && operation === "verify") {
        if (authUser?.role !== "super_admin") return { status: 403, body: { error: "Only Super Admin can verify animals" } };
        if (typeof body.approved !== "boolean") return { status: 400, body: { error: "Choose whether to approve the animal" } };
        patch.isActive = body.approved;
        patch.healthStatus = body.approved ? "HEALTHY" : "RESTING";
        patch.metadata = {
          ...current,
          status: body.approved ? "Available" : "Under Audit",
          approvalStatus: body.approved ? "APPROVED" : "REJECTED",
          approvedBy: body.approved ? authUser.name : null,
          approvedAt: body.approved ? (/* @__PURE__ */ new Date()).toISOString() : null,
          rejectionReason: body.approved ? null : String(body.reason || "Verification declined")
        };
      } else if (method === "POST" && operation === "status") {
        const status = body.status;
        if (!["Available", "In Transit", "In Seva", "Resting Buffer", "Vet Care", "Heat Hold", "Recovering", "Under Audit"].includes(status)) {
          return { status: 400, body: { error: "Choose a valid animal status" } };
        }
        if (!existing.isActive) return { status: 409, body: { error: "The animal must be approved before changing its operational status" } };
        patch.healthStatus = status === "Vet Care" || status === "Recovering" ? "MEDICAL_ATTENTION" : ["Resting Buffer", "Heat Hold", "Under Audit"].includes(status) ? "RESTING" : "HEALTHY";
        patch.metadata = { ...current, ...details, status, ...typeof body.reason === "string" ? { healthNotes: body.reason } : {} };
      } else if (method === "PUT" && !operation) {
        if (raw.price !== void 0 && raw.price !== existing.price && authUser?.role !== "super_admin") {
          return { status: 403, body: { error: "Only Super Admin can change animal prices" } };
        }
        if (raw.price !== void 0 && (!Number.isInteger(raw.price) || raw.price <= 0)) {
          return { status: 400, body: { error: "Enter a valid whole-rupee price" } };
        }
        if (raw.name !== void 0 && (typeof raw.name !== "string" || !raw.name.trim())) {
          return { status: 400, body: { error: "Enter an animal name" } };
        }
        patch.name = raw.name?.trim();
        if (raw.type !== void 0 && !animalType(raw.type)) {
          return { status: 400, body: { error: "Choose a valid animal type" } };
        }
        patch.type = raw.type === void 0 ? void 0 : animalType(raw.type);
        patch.breed = typeof raw.breed === "string" ? raw.breed : void 0;
        patch.ageYears = Number.isInteger(raw.ageYears) && raw.ageYears >= 0 ? raw.ageYears : void 0;
        patch.price = raw.price;
        patch.metadata = { ...current, ...details };
      } else if (method === "DELETE" && !operation) {
        patch.isActive = false;
        patch.healthStatus = "INACTIVE";
        patch.metadata = { ...current, removedAt: (/* @__PURE__ */ new Date()).toISOString() };
      } else {
        return { status: 404, body: { error: "Herd endpoint not found" } };
      }
      const updated = await prisma.animal.update({
        where: { id: existing.id, updatedAt: existing.updatedAt },
        data: patch,
        include: { gosala: true }
      });
      const animal = serializeAnimal(updated);
      if (method === "DELETE") {
        wsHub.broadcastToChannel("channel:animals", "ANIMAL_DELETED", { id: animal.id, name: animal.name });
        return { status: 200, body: { ok: true, deleted: animal.id } };
      }
      wsHub.broadcastToChannel("channel:animals", "ANIMAL_UPDATED", { animalId: animal.id });
      return { status: 200, body: { ok: true, success: true, animal } };
    } catch (err) {
      if (err?.code === "P2002") return { status: 409, body: { error: "That Gaushala already has an animal with this name" } };
      if (err?.code === "P2025") return { status: 409, body: { error: "The animal has changed. Refresh and try again." } };
      console.error("[herd] Failed to load or save animal", err);
      return { status: 503, body: { error: "The herd service is unavailable" } };
    }
  }
  const vetMatch = pathname.match(/^\/api\/vets(?:\/([^/]+))?$/);
  if (vetMatch) {
    const id = vetMatch[1];
    const staff = authUser && ["super_admin", "admin", "manager"].includes(authUser.role);
    if (method !== "GET" && !staff) return { status: 403, body: { error: "Veterinary roster changes require a staff account" } };
    const portfolio = staff && authUser.role !== "super_admin" ? await gosalasFor(authUser) : null;
    const include = { gosala: { select: { id: true, name: true, region: true } } };
    try {
      if (method === "GET" && !id) {
        const key2 = query.get("gosala") || query.get("gosalaId") || query.get("gosalaName");
        const vets = await prisma.empanelledVet.findMany({
          where: { AND: [
            ...portfolio ? [{ OR: [
              { gosalaId: { in: portfolio.map((g) => g.id) } },
              { gosalaId: null, assignedGosalas: { hasSome: portfolio.map((g) => g.name) } }
            ] }] : [],
            ...key2 ? [{ OR: [
              { gosalaId: key2 },
              { gosala: { name: key2 } },
              { assignedGosalas: { has: key2 } }
            ] }] : []
          ] },
          include,
          orderBy: { createdAt: "asc" }
        });
        return { status: 200, body: { ok: true, vets } };
      }
      const existing = id ? await prisma.empanelledVet.findUnique({ where: { id } }) : null;
      if (id && !existing) return { status: 404, body: { error: "Veterinarian not found" } };
      if (existing && portfolio) {
        const inPortfolio = existing.gosalaId ? portfolio.some((g) => g.id === existing.gosalaId) : existing.assignedGosalas.length > 0 && existing.assignedGosalas.every((name) => portfolio.some((g) => g.name === name));
        if (!inPortfolio) return { status: 403, body: { error: "Veterinarian is outside your Gaushala portfolio" } };
      }
      if (method === "DELETE" && existing) {
        await prisma.empanelledVet.delete({ where: { id: existing.id } });
        return { status: 200, body: { ok: true, deleted: existing.id } };
      }
      if (!(method === "PUT" && existing) && !(method === "POST" && !id)) {
        return { status: 404, body: { error: "Veterinary roster endpoint not found" } };
      }
      const raw = body.vet || body;
      const textFields = ["name", "qualification", "regNo", "clinic", "phone", "address", "specialization"];
      const fields = Object.fromEntries(textFields.map((field) => [field, typeof raw[field] === "string" ? raw[field].trim() : existing?.[field] ?? ""]));
      if (!fields.name || !fields.regNo) return { status: 400, body: { error: "Veterinarian name and registration number are required" } };
      const named = Array.isArray(raw.assignedGosalas) ? raw.assignedGosalas.filter((name) => typeof name === "string") : void 0;
      const key = raw.gosalaId ?? raw.gosalaName ?? (named?.length === 1 && named[0] !== "All Gaushalas" ? named[0] : void 0);
      const target = key ? await prisma.gosala.findFirst({
        where: { isActive: true, OR: [{ id: String(key) }, { name: { equals: String(key), mode: "insensitive" } }] }
      }) : null;
      if (key && !target) return { status: 400, body: { error: "Choose an existing Gaushala" } };
      const assigned = target || (!existing && portfolio?.length === 1 ? portfolio[0] : null);
      if (portfolio && (assigned && !portfolio.some((g) => g.id === assigned.id) || named && named.some((name) => !portfolio.some((g) => g.name === name)) || !existing && !assigned && !named?.length)) {
        return { status: 403, body: { error: "Choose Gaushalas in your portfolio" } };
      }
      const data = {
        ...fields,
        emergency24x7: typeof raw.emergency24x7 === "boolean" ? raw.emergency24x7 : existing?.emergency24x7 ?? true,
        gosalaId: assigned?.id ?? (named ? null : existing?.gosalaId ?? null),
        assignedGosalas: named ?? (assigned ? [assigned.name] : existing?.assignedGosalas ?? [])
      };
      const vet = existing ? await prisma.empanelledVet.update({ where: { id: existing.id, updatedAt: existing.updatedAt }, data, include }) : await prisma.empanelledVet.create({ data, include });
      wsHub.broadcastToChannel("channel:animals", "VET_UPDATED", { vetId: vet.id });
      return { status: existing ? 200 : 201, body: { ok: true, vet } };
    } catch (err) {
      if (err?.code === "P2002") return { status: 409, body: { error: "This veterinary registration number is already in use" } };
      if (err?.code === "P2025") return { status: 409, body: { error: "The veterinary record has changed. Refresh and try again." } };
      console.error("[vets]", err);
      return { status: 503, body: { error: "The veterinary roster is unavailable" } };
    }
  }
  if (method === "GET" && pathname === "/api/slots/blocks") {
    const denied = requireRole("super_admin", "admin", "manager");
    if (denied) return denied;
    const portfolio = authUser?.role === "super_admin" ? null : await gosalasFor(authUser);
    const blocks = await prisma.animalScheduleBlock.findMany({
      where: portfolio ? { animal: { gosalaId: { in: portfolio.map((g) => g.id) } } } : {},
      select: { animalName: true, animalId: true, date: true, timeSlot: true }
    });
    return { status: 200, body: { blocks } };
  }
  if (method === "POST" && pathname === "/api/slots/toggle-block") {
    const denied = requireRole("super_admin", "admin", "manager");
    if (denied) return denied;
    const { animal, date, time, reason, blocked } = body;
    if (typeof animal !== "string" || typeof date !== "string" || !date.trim() || !validSlotTime(time, 1)) {
      return { status: 400, body: { error: "Animal, date and time are required" } };
    }
    const portfolio = authUser?.role === "super_admin" ? null : await gosalasFor(authUser);
    const scope = portfolio ? { gosalaId: { in: portfolio.map((g) => g.id) } } : {};
    const { animal: record, ambiguous } = await findAnimal(animal, { ...scope, isActive: true });
    if (!record) return { status: ambiguous ? 409 : 404, body: { error: ambiguous ? "Choose an animal by ID" : "Animal not found in your portfolio" } };
    const next = await runLedgerTx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM animals WHERE id = ${record.id} FOR UPDATE`;
      const start = toMinutes(time);
      const timeSlot = `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`;
      const where = { animalId: record.id, date: { in: expandDateCandidates(date) } };
      const matches = (await tx.animalScheduleBlock.findMany({ where })).filter((row) => toMinutes(row.timeSlot) === start);
      const shouldBlock = typeof blocked === "boolean" ? blocked : !matches.length;
      if (!shouldBlock && matches.length) await tx.animalScheduleBlock.deleteMany({ where: { id: { in: matches.map((row) => row.id) } } });
      if (shouldBlock && !matches.length) {
        await tx.animalScheduleBlock.create({ data: {
          animalId: record.id,
          animalName: record.name,
          date: normalizeDateStr(date),
          timeSlot,
          reason: typeof reason === "string" ? reason : "Scheduled welfare block",
          blockedById: authUser.userId
        } });
      }
      return shouldBlock;
    });
    return { status: 200, body: { ok: true, blocked: next, unblocked: !next } };
  }
  const profileRoleMatch = pathname.match(/^\/api\/profiles(?:\/([^/]+))?$/);
  if (profileRoleMatch && authUser) {
    const role = authUser.role;
    if (profileRoleMatch[1] && profileRoleMatch[1] !== role) {
      return { status: 403, body: { error: "You can only access your own profile" } };
    }
    const fields = {
      customer: ["customerData", ["address", "city", "gotra", "preferredCeremony", "aadhaarNumber", "familyMembers"]],
      manager: ["managerData", ["dailySevaCeiling", "restingBufferMin"]],
      driver: ["driverData", ["vehicleNumber", "vehicleType", "licenseNumber"]],
      admin: ["adminData", ["designation", "department"]],
      super_admin: ["adminData", ["designation", "department"]]
    };
    const [field, editable] = fields[role];
    const profileFor = (user) => {
      const meta = metadataObject(user.metadata);
      return {
        id: user.id,
        uniqueId: user.uniqueId,
        role,
        name: user.name,
        email: user.email,
        phone: user.phone,
        avatar: user.avatar,
        [field]: meta[field]
      };
    };
    try {
      const user = await prisma.user.findUnique({ where: { id: authUser.userId } });
      if (!user?.isActive) return { status: 404, body: { error: "Your profile is unavailable" } };
      if (method === "GET") {
        const profile = profileFor(user);
        return { status: 200, body: profileRoleMatch[1] ? { profile } : { profiles: { [role]: profile } } };
      }
      if (!profileRoleMatch[1] || !["PUT", "POST"].includes(method)) {
        return { status: 404, body: { error: "Profile endpoint not found" } };
      }
      if (body.bankDetails || body.settlementSchedule) {
        return { status: 400, body: { error: "Use the wallet to manage payout accounts and settlements" } };
      }
      if (body.email && String(body.email).trim().toLowerCase() !== user.email.toLowerCase()) {
        return { status: 400, body: { error: "The sign-in email cannot be changed from this profile" } };
      }
      const meta = metadataObject(user.metadata);
      const incoming = metadataObject(body[field]);
      const changes = Object.fromEntries(editable.filter((key) => incoming[key] !== void 0).map((key) => [key, incoming[key]]));
      const updated = await prisma.user.update({
        where: { id: user.id, updatedAt: user.updatedAt },
        data: {
          name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : user.name,
          phone: typeof body.phone === "string" && body.phone.trim() ? body.phone.trim() : user.phone,
          metadata: { ...meta, ...Object.keys(changes).length ? { [field]: { ...metadataObject(meta[field]), ...changes } } : {} }
        }
      });
      return { status: 200, body: { success: true, profile: profileFor(updated) } };
    } catch (err) {
      if (err?.code === "P2025") return { status: 409, body: { error: "Your profile changed. Reload it and try again." } };
      console.error("[profiles]", err);
      return { status: 503, body: { error: "Profile service is unavailable" } };
    }
  }
  return { status: 404, body: { error: "Endpoint not found" } };
}

// server/apiEntry.ts
function resolveRequestUrl(req) {
  const rawUrl = req.url || "";
  let parsed;
  try {
    parsed = new URL(rawUrl, "http://localhost");
  } catch {
    parsed = new URL("/api", "http://localhost");
  }
  if (parsed.searchParams.has("__api_path")) {
    const apiPath = parsed.searchParams.get("__api_path") || "";
    parsed.searchParams.delete("__api_path");
    const cleanSubpath = apiPath.replace(/^\/+|\/+$/g, "");
    const reconstructedPath = cleanSubpath ? `/api/${cleanSubpath}` : "/api";
    const remainingQuery = parsed.searchParams.toString();
    return remainingQuery ? `${reconstructedPath}?${remainingQuery}` : reconstructedPath;
  }
  const matchedPath = req.headers?.["x-matched-path"] || "";
  if (matchedPath.startsWith("/api") && !matchedPath.includes("index.js")) {
    const remainingQuery = parsed.searchParams.toString();
    return remainingQuery ? `${matchedPath}?${remainingQuery}` : matchedPath;
  }
  const fwdUri = req.headers?.["x-forwarded-uri"] || "";
  if (fwdUri.startsWith("/api")) {
    return fwdUri;
  }
  let pathname = parsed.pathname;
  if (!pathname.startsWith("/api")) {
    pathname = "/api" + (pathname.startsWith("/") ? "" : "/") + pathname;
  }
  const query = parsed.searchParams.toString();
  return query ? `${pathname}?${query}` : pathname;
}
async function handler(req, res) {
  const origin = String(req.headers?.origin || "");
  if (process.env.NODE_ENV !== "production") {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    const allowed = (process.env.GOMAA_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (origin && allowed.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }
  const requestUrl = resolveRequestUrl(req);
  let rawBody = "";
  if (req.body) {
    rawBody = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  } else {
    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      rawBody = Buffer.concat(chunks).toString("utf-8");
    } catch {
      rawBody = "";
    }
  }
  try {
    const result = await handleApiRequest(
      req.method || "GET",
      requestUrl,
      rawBody,
      req.headers
    );
    if (!result) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: `Endpoint not found: ${req.method} ${requestUrl}` }));
      return;
    }
    await flushNotifications();
    res.statusCode = result.status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result.body));
  } catch (err) {
    console.error("[Vercel API Error]:", err);
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: err.message || "Internal server error" }));
  }
}
export {
  handler as default
};
