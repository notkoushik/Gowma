import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import request from "supertest"
import { createTestServer } from "./app.ts"
import { signJwt } from "../server/auth/jwt.ts"
import { generateUniqueId } from "../server/auth/authService.ts"
import type { Server } from "node:http"
import { prisma } from "../server/prisma.ts"

describe("GOMAA Sovereign RBAC & 80/20 Platform Economics Suite", () => {
  let server: Server
  let previousPlatformBp: number | null | undefined

  // Pre-configured cryptographic test tokens for each role hierarchy
  let superAdminToken: string
  let opsAdminToken1: string
  let opsAdminToken2: string
  let managerToken: string
  let customerToken: string
  let driverToken: string
  let steppedDownSuperAdminToken: string

  beforeAll(async () => {
    const database = new URL(process.env.DATABASE_URL || "postgresql://invalid")
    if (!["localhost", "127.0.0.1", "[::1]"].includes(database.hostname) ||
        !database.searchParams.get("schema")?.includes("test")) {
      throw new Error("RBAC tests require a disposable local PostgreSQL schema with 'test' in the name")
    }
    await prisma.masterPricingConfig.upsert({ where: { id: 1 }, update: { maxRadiusKm: 500 }, create: { id: 1 } })
    previousPlatformBp = (await prisma.walletConfig.findUnique({ where: { id: 1 } }))?.platformBp ?? null
    await prisma.walletConfig.upsert({ where: { id: 1 }, update: { platformBp: 2000 }, create: { id: 1, platformBp: 2000 } })
    for (const account of [
      { id: "USER-SA-SUPERADMIN", email: "superadmin@example.invalid", name: "Super Admin", role: "SUPER_ADMIN" },
      { id: "test-ops-east", email: "ops-east@example.invalid", name: "GOMAA Operations", role: "OPERATIONS_ADMIN" },
      { id: "test-ops-west", email: "ops-west@example.invalid", name: "Admin 1", role: "OPERATIONS_ADMIN" },
      { id: "USER-MGR-01", email: "manager@example.invalid", name: "Manager 1", role: "GOSALA_MANAGER" },
      { id: "test-customer-01", email: "customer@example.invalid", name: "Devotee", role: "CUSTOMER" },
      { id: "test-other-customer", email: "another-customer@example.invalid", name: "Another Devotee", role: "CUSTOMER" },
    ] as const) {
      await prisma.user.upsert({ where: { id: account.id }, update: account, create: { ...account, phone: "+91 90000 00000" } })
    }
    for (const [id, name, adminId] of [
      ["test-gosala-01", "Gaushala_01", "test-ops-east"],
      ["test-gosala-02", "Gaushala_02", "test-ops-east"],
      ["test-gosala-03", "Gaushala_03", "test-ops-west"],
    ]) {
      const values = { name, adminId, commissionValue: null, taxTreatment: "STANDARD_GST", customTaxPct: null, latitude: 17.4, longitude: 78.3, metadata: {} }
      await prisma.gosala.upsert({
        where: { id }, update: values,
        create: { ...values, id, region: "Test", address: "Fixture Street", contactPhone: "0000000000", contactEmail: "gaushala@example.invalid" },
      })
    }
    await prisma.gosalaManagerAssignment.upsert({
      where: { userId_gosalaId: { userId: "USER-MGR-01", gosalaId: "test-gosala-01" } },
      update: { status: "Active" },
      create: { userId: "USER-MGR-01", gosalaId: "test-gosala-01", region: "Test" },
    })
    await prisma.animal.upsert({
      where: { id: "test-seva-cow" }, update: { price: 3500 },
      create: { id: "test-seva-cow", gosalaId: "test-gosala-01", type: "COW", name: "Test Cow", price: 3500 },
    })
    await prisma.gosalaOffering.upsert({
      where: { id: "test-offering" }, update: {},
      create: { id: "test-offering", gosalaId: "test-gosala-01", name: "Test Offering", price: 200 },
    })
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input)
      if (url.hostname !== "router.project-osrm.org") throw new Error(`Unexpected external request: ${url.hostname}`)
      const distance = url.pathname.includes("78.55") ? 25000 : 5000
      return Response.json({ code: "Ok", routes: [{ distance, duration: 600, geometry: { coordinates: [[78.3, 17.4], [78.35, 17.4]] } }] })
    })
    server = createTestServer()

    // 1. Super Admin Captain
    superAdminToken = signJwt({
      userId: "USER-SA-SUPERADMIN",
      uniqueId: "GMA-SA-0001",
      name: "Super Admin",
      email: "superadmin@example.invalid",
      role: "super_admin",
      dbRole: "SUPER_ADMIN",
      gosalaIds: [],
      gosalaNames: ["All Network Gaushalas"],
      originalRole: "super_admin",
    })

    // 2. Regional Operations Admin 1 (Assigned to Gaushala_01 & Gaushala_02)
    opsAdminToken1 = signJwt({
      userId: "test-ops-east",
      uniqueId: "GMA-OPS-0104",
      name: "GOMAA Operations",
      email: "ops-east@example.invalid",
      role: "admin",
      dbRole: "OPERATIONS_ADMIN",
      adminId: "test-ops-east",
      gosalaIds: ["test-gosala-01", "test-gosala-02"],
      gosalaNames: ["Gaushala_01", "Gaushala_02"],
    })

    // 3. Regional Operations Admin 2 (Assigned to Gaushala_03 only)
    opsAdminToken2 = signJwt({
      userId: "test-ops-west",
      uniqueId: "GMA-OPS-0101",
      name: "Admin_1",
      email: "ops-west@example.invalid",
      role: "admin",
      dbRole: "OPERATIONS_ADMIN",
      adminId: "test-ops-west",
      gosalaIds: ["test-gosala-03"],
      gosalaNames: ["Gaushala_03"],
    })

    // 4. Custodian Manager (Assigned to Gaushala_01)
    managerToken = signJwt({
      userId: "USER-MGR-01",
      uniqueId: "GMA-MGR-0101",
      name: "Manager 1",
      email: "manager@example.invalid",
      role: "manager",
      dbRole: "GOSALA_MANAGER",
      gosalaIds: ["test-gosala-01"],
      gosalaNames: ["Gaushala_01"],
    })

    // 5. Devotee Customer
    customerToken = signJwt({
      userId: "test-customer-01",
      uniqueId: "GMA-DEV-0223",
      name: "Devotee (devpulseorg)",
      email: "customer@example.invalid",
      role: "customer",
      dbRole: "CUSTOMER",
      gosalaIds: [],
      gosalaNames: [],
    })

    // 6. Transit Driver
    driverToken = signJwt({
      userId: "test-driver-01",
      uniqueId: "GMA-DRV-3001",
      name: "Sunil Pawar (Transit Pilot)",
      email: "driver@example.invalid",
      role: "driver",
      dbRole: "DRIVER",
      gosalaIds: [],
      gosalaNames: [],
    })

    // 7. Super Admin stepped down into Operations context
    steppedDownSuperAdminToken = signJwt({
      userId: "USER-SA-SUPERADMIN",
      uniqueId: "GMA-SA-0001",
      name: "Super Admin",
      email: "superadmin@example.invalid",
      role: "admin",
      dbRole: "OPERATIONS_ADMIN",
      originalRole: "super_admin",
      isContextSwitched: true,
      contextSwitchedAt: Date.now(),
      adminId: "USER-SA-SUPERADMIN",
      gosalaIds: [],
      gosalaNames: [],
    })
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    if (previousPlatformBp === null) {
      await prisma.walletConfig.deleteMany({ where: { id: 1 } })
    } else if (previousPlatformBp !== undefined) {
      await prisma.walletConfig.update({ where: { id: 1 }, data: { platformBp: previousPlatformBp } })
    }
    await prisma.$disconnect()
  })

  // ===========================================================================
  // SECTION 1: AUTHENTICATION, CRYPTOGRAPHIC UNIQUE ID & SESSION INTEGRITY
  // ===========================================================================
  describe("1. Authentication & Session Gatekeeping", () => {
    it("rejects unauthenticated requests to protected endpoints with 401", async () => {
      const res = await request(server).get("/api/users")
      expect(res.status).toBe(401)
      expect(res.body.ok).toBe(false)
      expect(res.body.error).toMatch(/Authentication required/i)
    })

    it("rejects forged or malformed Authorization headers with 401", async () => {
      const res = await request(server)
        .get("/api/users")
        .set("Authorization", "Bearer invalid-tampered-token-xyz")
      expect(res.status).toBe(401)
      expect(res.body.ok).toBe(false)
    })

    it("allows public access to baseline public endpoints", async () => {
      const res = await request(server).get("/api/health")
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
    })

    it("identifies Super Admin correctly on /api/auth/me with GMA-SA-* uniqueId", async () => {
      const res = await request(server)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${superAdminToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.user.role).toBe("super_admin")
      expect(res.body.user.email).toBe("superadmin@example.invalid")
      expect(res.body.user.uniqueId).toBe("GMA-SA-0001")
      expect(res.body.user.uniqueId).toMatch(/^GMA-SA-/)
    })

    it("identifies Operations Admin correctly on /api/auth/me with GMA-OPS-* uniqueId", async () => {
      const res = await request(server)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.user.role).toBe("admin")
      expect(res.body.user.email).toBe("ops-east@example.invalid")
      expect(res.body.user.uniqueId).toBe("GMA-OPS-0104")
      expect(res.body.user.uniqueId).toMatch(/^GMA-OPS-/)
    })

    it("identifies Gaushala Manager correctly on /api/auth/me with GMA-MGR-* uniqueId", async () => {
      const res = await request(server)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${managerToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.user.role).toBe("manager")
      expect(res.body.user.email).toBe("manager@example.invalid")
      expect(res.body.user.uniqueId).toBe("GMA-MGR-0101")
      expect(res.body.user.uniqueId).toMatch(/^GMA-MGR-/)
    })

    it("identifies Customer Devotee correctly on /api/auth/me with GMA-DEV-* uniqueId", async () => {
      const res = await request(server)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${customerToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.user.role).toBe("customer")
      expect(res.body.user.uniqueId).toBe("GMA-DEV-0223")
      expect(res.body.user.uniqueId).toMatch(/^GMA-DEV-/)
    })

    it("identifies Transit Driver correctly on /api/auth/me with GMA-DRV-* uniqueId", async () => {
      const res = await request(server)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${driverToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.user.role).toBe("driver")
      expect(res.body.user.uniqueId).toBe("GMA-DRV-3001")
      expect(res.body.user.uniqueId).toMatch(/^GMA-DRV-/)
    })

    it("verifies generateUniqueId produces cryptographic prefixes for each role hierarchy", () => {
      const saId = generateUniqueId("super_admin")
      expect(saId).toMatch(/^GMA-SA-\d{4}$/)

      const opsId = generateUniqueId("admin", "+91 98765 43210")
      expect(opsId).toBe("GMA-OPS-3210")

      const mgrId = generateUniqueId("manager", "+91 91234 56789")
      expect(mgrId).toBe("GMA-MGR-6789")

      const drvId = generateUniqueId("driver", "+91 99887 76655")
      expect(drvId).toBe("GMA-DRV-6655")

      const devId = generateUniqueId("customer", "+91 95544 33221")
      expect(devId).toBe("GMA-DEV-3221")
    })

    it("validates login endpoint error responses when fields are missing", async () => {
      const res = await request(server)
        .post("/api/auth/login")
        .send({})
      expect(res.status).toBe(400)
      expect(res.body.ok).toBe(false)
    })
  })

  // ===========================================================================
  // SECTION 2: RBAC HIERARCHY & USER DIRECTORY PRIVACY (SUPER ADMIN ONLY)
  // ===========================================================================
  describe("2. User Directory & RBAC Isolation (Super Admin Exclusivity)", () => {
    it("grants Super Admin exclusive access to view the global user directory", async () => {
      const res = await request(server)
        .get("/api/users")
        .set("Authorization", `Bearer ${superAdminToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(Array.isArray(res.body.users)).toBe(true)
      expect(res.body.users.length).toBeGreaterThan(0)
    })

    it("limits the Operations Admin directory to their portfolio", async () => {
      const res = await request(server).get("/api/users").set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(res.status).toBe(200)
      const ids = res.body.users.map((user: { id: string }) => user.id)
      expect(ids).toContain("USER-MGR-01")
      expect(ids).not.toContain("USER-SA-SUPERADMIN")
      expect(ids).not.toContain("test-ops-west")
    })

    it("limits the manager directory to their own account and assigned customers and drivers", async () => {
      const res = await request(server).get("/api/users").set("Authorization", `Bearer ${managerToken}`)
      expect(res.status).toBe(200)
      expect(res.body.users.map((user: { id: string }) => user.id)).toEqual(["USER-MGR-01"])
    })

    it("strictly blocks Devotee/Customer from reading the user directory (HTTP 403)", async () => {
      const res = await request(server)
        .get("/api/users")
        .set("Authorization", `Bearer ${customerToken}`)
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })

    it("strictly blocks Transit Driver from reading the user directory (HTTP 403)", async () => {
      const res = await request(server)
        .get("/api/users")
        .set("Authorization", `Bearer ${driverToken}`)
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })

    it("blocks Operations Admin from creating another Operations Admin (HTTP 403)", async () => {
      const res = await request(server)
        .post("/api/users")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({
          name: "Rogue User Creation",
          email: "rogue@gomaa.test",
          phone: "+91 99999 88888",
          role: "admin",
          password: "TestPassword123!",
        })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })

    it("strictly blocks Operations Admin from deleting a user via DELETE /api/users/:id (HTTP 403)", async () => {
      const res = await request(server)
        .delete("/api/users/any-target-user-id")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })
  })

  // ===========================================================================
  // SECTION 3: FINANCIAL GOVERNANCE & SOVEREIGN CAPTAIN POWER
  // ===========================================================================
  describe("3. Financial Controls & Master Treasury Governance", () => {
    it("strictly blocks Operations Admin from modifying Master Pricing Config (HTTP 403)", async () => {
      const res = await request(server)
        .put("/api/pricing-config")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({
          standardMin: 90,
          commissionPct: 10,
        })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
      expect(res.body.error).toMatch(/Insufficient privileges/i)
    })

    it("strictly blocks Custodian Manager from modifying Master Pricing Config (HTTP 403)", async () => {
      const res = await request(server)
        .put("/api/pricing-config")
        .set("Authorization", `Bearer ${managerToken}`)
        .send({ commissionPct: 5 })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })

    it("strictly blocks Operations Admin from executing batch settlement sweeps (HTTP 403)", async () => {
      const res = await request(server)
        .post("/api/settlements/batch-approve")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({ batchId: "BATCH-2026-TEST" })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })

    it("strictly blocks Operations Admin from executing settlement advances (HTTP 403)", async () => {
      const res = await request(server)
        .post("/api/settlements/advance")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({ amount: 50000, gosalaId: "gaushala_01_id" })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
    })
  })

  // ===========================================================================
  // SECTION 4: MULTI-TENANT GAUSHALA ISOLATION & ROLE TREE BOUNDARIES
  // ===========================================================================
  describe("4. Multi-Tenant Operations Admin Portfolio Boundaries", () => {
    it("prevents Operations Admin from assigning managers to Gaushalas outside their operational portfolio", async () => {
      // opsAdminToken1 is assigned to ["Gaushala_01", "Gaushala_02"].
      // Attempting to assign a manager to "Gaushala_99_Foreign" must be rejected with 403.
      const res = await request(server)
        .post("/api/managers")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({
          name: "Intruder Manager",
          email: "intruder.mgr@gomaa.test",
          phone: "+91 91234 56789",
          gosalas: ["Gaushala_99_Foreign_Out_Of_Scope"],
        })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
      expect(res.body.error).toMatch(/operational portfolio/i)
    })

    it("strictly scopes bookings retrieval by assigned Gaushala portfolio", async () => {
      const res = await request(server)
        .get("/api/bookings")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(res.status).toBe(200)
      expect(Array.isArray(res.body.bookings)).toBe(true)
      // Any bookings returned must belong to Gaushala_01 or Gaushala_02
      if (res.body.bookings?.length > 0) {
        for (const booking of res.body.bookings) {
          const gName = booking.gosala || booking.gosalaName
          expect(["Gaushala_01", "Gaushala_02"]).toContain(gName)
        }
      }
    })

    it("GET /api/gosalas strictly isolates Gaushala_01 and Gaushala_02 to Operations Admin 1 (ops-east@example.invalid)", async () => {
      const res = await request(server)
        .get("/api/gosalas")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      const names = res.body.gosalas.map((g: any) => g.name)
      expect(names).toContain("Gaushala_01")
      expect(names).toContain("Gaushala_02")
      expect(names).not.toContain("Gaushala_03")
    })

    it("GET /api/gosalas strictly isolates Gaushala_03 to Operations Admin 2 (ops-west@example.invalid)", async () => {
      const res = await request(server)
        .get("/api/gosalas")
        .set("Authorization", `Bearer ${opsAdminToken2}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      const names = res.body.gosalas.map((g: any) => g.name)
      expect(names).toContain("Gaushala_03")
      expect(names).not.toContain("Gaushala_01")
      expect(names).not.toContain("Gaushala_02")
    })

    it("Super Admin in stepped-down Operations context has zero foreign Gaushala leakage", async () => {
      const res = await request(server)
        .get("/api/gosalas")
        .set("Authorization", `Bearer ${steppedDownSuperAdminToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      const names = res.body.gosalas.map((g: any) => g.name)
      expect(names).not.toContain("Gaushala_01")
      expect(names).not.toContain("Gaushala_02")
      expect(names).not.toContain("Gaushala_03")
    })

    it("Super Admin in Captain mode has sovereign global visibility across ALL Gaushalas", async () => {
      const res = await request(server)
        .get("/api/gosalas")
        .set("Authorization", `Bearer ${superAdminToken}`)
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      const names = res.body.gosalas.map((g: any) => g.name)
      expect(names).toContain("Gaushala_01")
      expect(names).toContain("Gaushala_02")
      expect(names).toContain("Gaushala_03")
    })

    it("strictly denies cross-tenant Gaushala modification (Operations Admin 2 trying to update Gaushala_01)", async () => {
      const res = await request(server)
        .put("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${opsAdminToken2}`)
        .send({ capacity: 999 })
      expect(res.status).toBe(403)
      expect(res.body.ok).toBe(false)
      expect(res.body.error).toMatch(/operational portfolio/i)
    })

    it("strictly blocks unauthorized roles (Customer & Driver) from modifying Gaushala (HTTP 403)", async () => {
      const resCust = await request(server)
        .put("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${customerToken}`)
        .send({ capacity: 500 })
      expect(resCust.status).toBe(403)

      const resDrv = await request(server)
        .put("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${driverToken}`)
        .send({ capacity: 500 })
      expect(resDrv.status).toBe(403)
    })

    it("allows Operations Admin 1 to update Gaushala_01 with metadata persisting directly into PostgreSQL", async () => {
      const testCapacity = 450
      const testTrustNo = "TRUST-MH-VET-2026-QA"
      const testVisitingHours = "06:30 AM - 07:30 PM"

      const res = await request(server)
        .put("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
        .send({
          capacity: testCapacity,
          trustRegistrationNo: testTrustNo,
          visitingHours: testVisitingHours,
          contactEmail: "ops-east@example.invalid",
        })
      expect(res.status).toBe(200)
      expect(res.body.ok).toBe(true)
      expect(res.body.gosala.capacity).toBe(testCapacity)
      expect(res.body.gosala.trustRegistrationNo).toBe(testTrustNo)
      expect(res.body.gosala.visitingHours).toBe(testVisitingHours)

      // Query GET /api/gosalas to verify atomic DB persistence
      const fetchRes = await request(server)
        .get("/api/gosalas")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(fetchRes.status).toBe(200)
      const g1 = fetchRes.body.gosalas.find((g: any) => g.name === "Gaushala_01")
      expect(g1).toBeDefined()
      expect(g1.capacity).toBe(testCapacity)
      expect(g1.trustRegistrationNo).toBe(testTrustNo)
      expect(g1.visitingHours).toBe(testVisitingHours)
    })

    it("strictly blocks non-super-admins from deleting Gaushalas via DELETE /api/gosalas/:id (HTTP 403)", async () => {
      const resAdmin = await request(server)
        .delete("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${opsAdminToken1}`)
      expect(resAdmin.status).toBe(403)
      expect(resAdmin.body.error).toMatch(/Only Super Admin Captain can decommission/i)

      const resCust = await request(server)
        .delete("/api/gosalas/Gaushala_01")
        .set("Authorization", `Bearer ${customerToken}`)
      expect(resCust.status).toBe(403)
    })

    it("strictly blocks Customers and Drivers from registering Gaushalas via POST /api/gosalas (HTTP 403)", async () => {
      const resCust = await request(server)
        .post("/api/gosalas")
        .set("Authorization", `Bearer ${customerToken}`)
        .send({
          name: "Rogue Unauthorized Sanctuary",
          region: "Mumbai Western Suburbs (Borivali / Andheri)",
          address: "Unauthorized Path 123",
        })
      expect(resCust.status).toBe(403)
      expect(resCust.body.error).toMatch(/Only platform administrators/i)

      const resDrv = await request(server)
        .post("/api/gosalas")
        .set("Authorization", `Bearer ${driverToken}`)
        .send({
          name: "Rogue Driver Sanctuary",
          region: "Pune Metropolitan (Shivajinagar / Kothrud)",
          address: "Driver Depot 456",
        })
      expect(resDrv.status).toBe(403)
    })
  })

  // ===========================================================================
  // SECTION 5: RUGGED 80/20 PLATFORM ECONOMICS & PAYSLIP SPLITTING
  // ===========================================================================
  describe("5. Server-authoritative booking quotes", () => {
    function quote(input: Record<string, unknown> = {}) {
      return request(server)
        .post("/api/pricing/calculate")
        .set("Authorization", `Bearer ${customerToken}`)
        .send({
          gosalaId: "test-gosala-01",
          animal: "test-seva-cow",
          durationMin: 60,
          destinationLat: 17.4,
          destinationLng: 78.35,
          ...input,
        })
    }

    it("quotes baseline seva and ignores client-supplied rates", async () => {
      const res = await quote({ baseRate: 1, commissionPct: 99, taxPct: 0, distanceKm: 500 })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ base: 3500, transport: 0, tax: 420, total: 3920, commission: 700, commissionPct: 20, gosalaPayable: 2800 })
    })

    it("adds time, road transport and offerings at their persisted rates", async () => {
      const res = await quote({ durationMin: 120, destinationLng: 78.55, selectedAddons: [{ id: "test-offering", qty: 1 }] })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ base: 3500, extraTime: 1000, transport: 1000, addons: 200, discount: 0, tax: 684, total: 6384, commission: 900, gosalaPayable: 4800 })
    })

    it("uses an approved commission override", async () => {
      await prisma.gosala.update({ where: { id: "test-gosala-01" }, data: { commissionValue: 15 } })
      await prisma.animal.update({ where: { id: "test-seva-cow" }, data: { price: 4000 } })
      const res = await quote()
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ commission: 600, gosalaPayable: 3400 })
    })

    it("uses the stored tax treatment and commission when both apply", async () => {
      await prisma.gosala.update({ where: { id: "test-gosala-01" }, data: { commissionValue: null, taxTreatment: "SECTION_80G_EXEMPT" } })
      await prisma.animal.update({ where: { id: "test-seva-cow" }, data: { price: 5000 } })
      const res = await quote()
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ tax: 0, total: 5000, commission: 1000, gosalaPayable: 4000 })
    })

    it("conserves the quoted amount across a range of prices", async () => {
      await prisma.gosala.update({ where: { id: "test-gosala-01" }, data: { commissionValue: null, taxTreatment: "STANDARD_GST", customTaxPct: 18 } })
      for (const amount of [1500, 2750, 3333, 4999, 7500, 10000, 25000, 50000, 75555, 100000]) {
        await prisma.animal.update({ where: { id: "test-seva-cow" }, data: { price: amount } })
        const res = await quote()
        expect(res.status).toBe(200)
        expect(res.body.commission + res.body.gosalaPayable).toBe(amount)
        expect(res.body.total).toBe(amount + Math.round(amount * 0.18))
      }
    })
  })

  describe("Persisted operations and isolation", () => {
    const staff = () => `Bearer ${managerToken}`
    const customer = () => `Bearer ${customerToken}`
    const superAdmin = () => `Bearer ${superAdminToken}`

    it("persists operational hubs and deduplicates a repeated registration", async () => {
      const hub = { state: "Telangana", city: "Hyderabad", name: `Module hub ${crypto.randomUUID()}`, lat: 17.4, lng: 78.3 }
      const first = await request(server).post("/api/hubs").set("Authorization", superAdmin()).send(hub)
      const repeat = await request(server).post("/api/hubs").set("Authorization", superAdmin()).send(hub)
      expect(first.status).toBe(201)
      expect(repeat.body.hub.id).toBe(first.body.hub.id)
      const saved = await prisma.operationalHubRecord.findUniqueOrThrow({ where: { id: first.body.hub.id } })
      expect(saved.data).toMatchObject({ name: hub.name })
      const listed = await request(server).get("/api/hubs")
      expect(listed.body.hubs).toContainEqual(expect.objectContaining({ id: saved.id }))
    })

    it("edits the signed-in account and rejects cross-role profile access", async () => {
      const updated = await request(server).put("/api/profiles/customer").set("Authorization", customer())
        .send({ id: "test-other-customer", name: "Updated Devotee", customerData: { city: "Hyderabad" } })
      expect(updated.status).toBe(200)
      expect(updated.body.profile.id).toBe("test-customer-01")
      const fresh = await request(server).get("/api/profiles").set("Authorization", customer())
      expect(Object.keys(fresh.body.profiles)).toEqual(["customer"])
      expect(fresh.body.profiles.customer.customerData.city).toBe("Hyderabad")
      expect((await prisma.user.findUniqueOrThrow({ where: { id: "test-other-customer" } })).name).toBe("Another Devotee")
      expect((await request(server).get("/api/profiles/admin").set("Authorization", customer())).status).toBe(403)
    })

    it("rolls back manager provisioning if the Gaushala cannot be registered", async () => {
      const email = `manager-${crypto.randomUUID()}@example.invalid`
      const attempted = await request(server).post("/api/gosalas").set("Authorization", superAdmin())
        .send({ name: "Gaushala_01", region: "Test", address: "Fixture Street",
          newManager: { name: "Pending Manager", email, password: "FixturePassword123" } })
      expect(attempted.status).toBe(409)
      expect(await prisma.user.count({ where: { email } })).toBe(0)
      const registered = await request(server).post("/api/gosalas").set("Authorization", superAdmin())
        .send({ name: `Fixture shelter ${crypto.randomUUID()}`, region: "Test", address: "Fixture Street",
          newManager: { name: "Pending Manager", email, password: "FixturePassword123" } })
      expect(registered.status).toBe(201)
      expect(registered.body.gosala.metadata.newManager).toBeUndefined()
      expect(await prisma.gosalaManagerAssignment.count({ where: { gosalaId: registered.body.gosala.id } })).toBe(1)
      const manager = await prisma.user.findUniqueOrThrow({ where: { email } })
      const wallet = await prisma.wallet.create({ data: { userId: manager.id, kind: "USER" } })
      const archived = await request(server).delete(`/api/managers/${manager.id}`).set("Authorization", superAdmin())
      expect(archived.status).toBe(200)
      expect((await prisma.user.findUniqueOrThrow({ where: { email } })).isActive).toBe(false)
      expect(await prisma.wallet.count({ where: { id: wallet.id } })).toBe(1)
      expect(await prisma.gosalaManagerAssignment.count({ where: { userId: manager.id, status: "Inactive" } })).toBe(1)
    })

    it("persists herd approval and operational policy with Gaushala scoping", async () => {
      const name = `Module cow ${crypto.randomUUID()}`
      const input = { name, gosalaId: "test-gosala-01", type: "Buffalo", price: 3600 }
      const created = await request(server).post("/api/animals").set("Authorization", staff()).send(input)
      expect(created.status).toBe(201)
      expect(created.body.animal).toMatchObject({ status: "Under Audit", type: "Buffalo" })
      expect((await request(server).post("/api/animals").set("Authorization", staff()).send(input)).status).toBe(409)
      expect((await request(server).post("/api/animals").set("Authorization", staff()).send({ ...input, gosalaId: "test-gosala-03" })).status).toBe(403)
      const { id } = created.body.animal
      const approval = await request(server).post(`/api/animals/${id}/verify`).set("Authorization", superAdmin()).send({ approved: true })
      expect(approval.status).toBe(200)
      const changed = await request(server).post(`/api/animals/${id}/status`).set("Authorization", staff())
        .send({ status: "Vet Care", reason: "Welfare check", maxDailyTrips: 1, cooldownMinutes: 120 })
      expect(changed.status).toBe(200)
      const fresh = await request(server).get("/api/animals").set("Authorization", staff())
      expect(fresh.body.animals.find((row: { id: string }) => row.id === id))
        .toMatchObject({ approvalStatus: "APPROVED", status: "Vet Care", maxDailyTrips: 1, healthNotes: "Welfare check" })
      const available = await request(server).get("/api/availability").query({ animal: id, date: "17 Mar 2032", time: "10:00" })
      expect(available.body.available).toBe(false)
      expect((await request(server).delete(`/api/animals/${id}`).set("Authorization", customer())).status).toBe(403)
    })

    it("uses manual blocks consistently in availability and checkout holds", async () => {
      const slot = { animal: "test-seva-cow", date: "17 Mar 2032", time: "10:00" }
      await request(server).post("/api/slots/toggle-block").set("Authorization", staff()).send({ ...slot, blocked: false })
      for (const time of [slot.time, "10:00 AM"]) {
        const result = await request(server).post("/api/slots/toggle-block").set("Authorization", staff()).send({ ...slot, time, blocked: true })
        expect(result.body.blocked).toBe(true)
      }
      expect(await prisma.animalScheduleBlock.count({ where: { animalId: slot.animal, date: slot.date } })).toBe(1)
      const available = await request(server).get("/api/availability").query(slot)
      expect(available.body).toMatchObject({ available: false, status: "Blocked" })
      const hold = await request(server).post("/api/hold").set("Authorization", customer()).send({ ...slot, start: slot.time, durationMin: 60 })
      expect(hold.status).toBe(409)
      const reopened = await request(server).post("/api/slots/toggle-block").set("Authorization", staff()).send({ ...slot, blocked: false })
      expect(reopened.body.blocked).toBe(false)
      expect((await request(server).get("/api/availability").query(slot)).body.available).toBe(true)
    })

    it("prevents a veterinary registration number from overwriting another Gaushala's record", async () => {
      const regNo = `QA-${crypto.randomUUID()}`
      const created = await request(server).post("/api/vets").set("Authorization", staff())
        .send({ name: "Dr. Original", regNo, gosalaId: "test-gosala-01" })
      expect(created.status).toBe(201)
      const attempted = await request(server).post("/api/vets").set("Authorization", `Bearer ${opsAdminToken2}`)
        .send({ name: "Dr. Replacement", regNo, gosalaId: "test-gosala-03" })
      expect(attempted.status).toBe(409)
      expect((await prisma.empanelledVet.findUniqueOrThrow({ where: { regNo } })).name).toBe("Dr. Original")
    })

    it("uses the saved Gaushala offering catalog for checkout quotes", async () => {
      const item = { id: "qa-offering", name: "Fixture offering", price: 275, maxQty: 2, inStock: true }
      const edited = await request(server).put("/api/gosalas/test-gosala-01").set("Authorization", staff()).send({ items: [item] })
      expect(edited.status).toBe(200)
      const input = { gosalaId: "test-gosala-01", animal: "test-seva-cow", destinationLat: 17.4, destinationLng: 78.35 }
      const quote = await request(server).post("/api/pricing/calculate").set("Authorization", customer())
        .send({ ...input, selectedAddons: [{ id: item.id, qty: 2 }] })
      expect(quote.status).toBe(200)
      expect(quote.body.addons).toBe(550)
      const removed = await request(server).post("/api/pricing/calculate").set("Authorization", customer())
        .send({ ...input, selectedAddons: [{ id: "item-mala", qty: 1 }] })
      expect(removed.status).toBe(400)
    })

    it("enforces the saved service radius on checkout quotes", async () => {
      const saved = await request(server).put("/api/pricing-config").set("Authorization", superAdmin()).send({ maxRadiusKm: 15 })
      expect(saved.body.config.maxRadiusKm).toBe(15)
      const quote = await request(server).post("/api/pricing/calculate").set("Authorization", customer())
        .send({ gosalaId: "test-gosala-01", animal: "test-seva-cow", destinationLat: 17.4, destinationLng: 78.55 })
      expect(quote.status).toBe(400)
    })
  })
})
