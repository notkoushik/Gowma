import fs from "fs"
import path from "path"
import { prisma } from "../prisma.ts"
import { getGosalaMeta } from "../gosalaMeta.ts"
import { runLedgerTx, type Tx } from "./ledgerService.ts"
import { metadataObject } from "./animalRecords.ts"
import {
  adminCreateUser,
} from "../auth/authService.ts"
import { getAllOperationalHubs } from "./hubService.ts"
import { getDefaultZoneForState } from "../data/indiaGeoData.ts"
import crypto from "node:crypto"

export interface OperationalRegion {
  id: string
  state: string
  district: string
  name: string
  zone: "North" | "South" | "East" | "West" | "Central" | "Rural"
  defaultMaxRadiusKm: number
  pincodePrefixes: string[]
  assignedAdminId?: string | null
  assignedAdminName?: string | null
  assignedAdminEmail?: string | null
  assignedAdminPhone?: string | null
  assignedAt?: string | null
  status: "Active" | "Inactive"
  createdAt: string
  isCustom?: boolean
}

export interface OperationalAdminBankDetails {
  accountHolder: string
  bankName: string
  accountNumber: string
  ifscCode: string
  upiId?: string
  branchName?: string
  isVerified?: boolean
}

export interface OperationalAdminSummary {
  id: string
  uniqueId?: string
  name: string
  email: string
  phone: string
  role: "admin"
  dbRole: "OPERATIONS_ADMIN"
  isActive: boolean
  assignedRegion?: OperationalRegion | null
  assignedRegionId?: string | null
  assignedRegionName?: string | null
  bankDetails?: OperationalAdminBankDetails
  assignedGosalaNames: string[]
  assignedGosalaCount: number
  assignedManagerCount: number
  activeBookingsCount: number
  department?: string
  designation?: string
  createdAt?: string
  isFree: boolean
}

export interface DataMigrationRecord {
  id: string
  timestamp: string
  sourceAdminId: string
  sourceAdminName: string
  sourceAdminEmail: string
  targetAdminId: string
  targetAdminName: string
  targetAdminEmail: string
  regionId?: string
  regionName: string
  transferredGosalas: string[]
  transferredManagersCount: number
  transferredBookingsCount: number
  sourceDeactivated: boolean
  bankingHandoverStatus: "COMPLETED" | "PENDING_VERIFICATION"
  targetBankDetailsSummary: string
  operatorRole: string
  operatorName: string
  notes?: string
}

const CUSTOM_REGIONS_FILE = path.resolve(
  process.cwd(),
  "server/data/custom_regions.json",
)
const MIGRATION_HISTORY_FILE = path.resolve(
  process.cwd(),
  "server/data/migration_history.json",
)

function readLegacyFile<T>(file: string): T[] {
  if (!fs.existsSync(file)) return []
  const rows: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
  if (!Array.isArray(rows)) throw new Error("Invalid legacy operations data")
  return rows as T[]
}

const districtKey = (state: string, district: string) => `${state.trim().toLowerCase()}::${district.trim().toLowerCase()}`

async function saveRegion(db: Tx, region: OperationalRegion) {
  const data = JSON.parse(JSON.stringify(region))
  const row = await db.operationalRegionRecord.upsert({
    where: { districtKey: districtKey(region.state, region.district) },
    create: { id: region.id, districtKey: districtKey(region.state, region.district), data },
    update: { data },
  })
  return { ...region, id: row.id }
}

/**
 * Returns all registered Operational Regions (combining curated baseline hubs and custom regions)
 */
export async function getAllOperationalRegions(db: Tx = prisma): Promise<OperationalRegion[]> {
  const stored = await db.operationalRegionRecord.findMany()
  const regionOverrides = stored.map((row) => ({ ...(row.data as unknown as OperationalRegion), id: row.id }))
  const keys = new Set(stored.map((row) => row.districtKey))
  const legacy = readLegacyFile<OperationalRegion>(CUSTOM_REGIONS_FILE)
    .filter((region) => !keys.has(districtKey(region.state, region.district)))

  // Baseline regions from curated hubs
  const baselineHubs = await getAllOperationalHubs(db)
  const baselineRegions: OperationalRegion[] = baselineHubs.map((h) => ({
    id: h.id,
    state: h.state,
    district: h.city,
    name: h.name,
    zone: h.zone,
    defaultMaxRadiusKm: h.defaultMaxRadiusKm || 35,
    pincodePrefixes: h.pincodePrefixes || [],
    assignedAdminId: (h as any).assignedAdminId || null,
    assignedAdminName: (h as any).assignedAdminName || null,
    assignedAdminEmail: (h as any).assignedAdminEmail || null,
    assignedAdminPhone: (h as any).assignedAdminPhone || null,
    status: (h as any).status || "Active",
    createdAt: h.createdAt || "2026-01-01T00:00:00.000Z",
    isCustom: !!h.isCustom,
  }))

  const combined = [...regionOverrides, ...legacy]
  for (const b of baselineRegions) {
    if (!combined.some((c) => c.id === b.id)) {
      combined.push(b)
    }
  }

  // Cross-reference with operational admins in DB
  try {
    const opsAdmins = await db.user.findMany({
      where: { role: "OPERATIONS_ADMIN", isActive: true },
      select: { id: true, name: true, email: true, phone: true, metadata: true },
    })

    for (const r of combined) {
      if (!r.assignedAdminId && !keys.has(districtKey(r.state, r.district))) {
        // Check if any admin has this region assigned in userMeta
        const matchingAdmin = opsAdmins.find((a) => {
          const meta = metadataObject(a.metadata)
          return (
            meta.assignedRegion?.id === r.id ||
            (meta.assignedRegion?.state === r.state &&
              meta.assignedRegion?.district === r.district)
          )
        })

        if (matchingAdmin) {
          r.assignedAdminId = matchingAdmin.id
          r.assignedAdminName = matchingAdmin.name
          r.assignedAdminEmail = matchingAdmin.email
          r.assignedAdminPhone = matchingAdmin.phone
        }
      }
    }
  } catch (e) {}

  // Strictly enforce 1 District = 1 Entry across all operational regions
  const districtMap = new Map<string, OperationalRegion>()
  for (const r of combined) {
    const cleanState = (r.state || "").trim().toLowerCase()
    const cleanDistrict = (r.district || "").trim().toLowerCase()
    if (!cleanState || !cleanDistrict) continue
    const key = `${cleanState}::${cleanDistrict}`
    const existing = districtMap.get(key)
    if (!existing) {
      districtMap.set(key, r)
    } else if (!existing.assignedAdminId && r.assignedAdminId) {
      districtMap.set(key, r)
    } else if (
      r.assignedAdminId &&
      r.assignedAt &&
      (!existing.assignedAt || r.assignedAt > existing.assignedAt)
    ) {
      districtMap.set(key, r)
    }
  }

  return Array.from(districtMap.values())
}

/**
 * Create a new Operational Region
 */
export async function createOperationalRegion(payload: {
  state: string
  district: string
  name?: string
  zone?: "North" | "South" | "East" | "West" | "Central" | "Rural"
  defaultMaxRadiusKm?: number
  pincodePrefixes?: string[]
  assignedAdminId?: string | null
}): Promise<OperationalRegion> {
  const state = (payload.state || "").trim()
  const district = (payload.district || "").trim()
  if (!state || !district) throw new Error("State and district are required")
  return runLedgerTx(async (tx) => {
    const previous = (await getAllOperationalRegions(tx)).find((region) =>
      districtKey(region.state, region.district) === districtKey(state, district))
    const region: OperationalRegion = {
      id: previous?.id ?? `reg-${crypto.randomUUID()}`,
      state, district,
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
      createdAt: previous?.createdAt ?? new Date().toISOString(),
      isCustom: true,
    }
    const saved = await saveRegion(tx, region)
    return payload.assignedAdminId ? assignRegionAdmin(saved.id, payload.assignedAdminId, tx) : saved
  })
}

export async function assignRegionAdmin(
  regionId: string,
  adminId: string | null,
  transaction?: Tx,
): Promise<OperationalRegion> {
  const apply = async (tx: Tx) => {
    const region = (await getAllOperationalRegions(tx)).find((row) => row.id === regionId)
    if (!region) throw new Error("Operational region not found")
    const admin = adminId ? await tx.user.findUnique({ where: { id: adminId } }) : null
    if (adminId && (!admin?.isActive || admin.role !== "OPERATIONS_ADMIN")) {
      throw new Error("Choose an active Operations Admin")
    }
    if (region.assignedAdminId && region.assignedAdminId !== adminId) {
      const previous = await tx.user.findUnique({ where: { id: region.assignedAdminId } })
      if (previous) {
        const previousMeta = metadataObject(previous.metadata)
        if (previousMeta.assignedRegion?.id === regionId) {
          const { assignedRegion, ...metadata } = previousMeta
          await tx.user.update({ where: { id: previous.id }, data: { metadata } })
        }
      }
    }
    const saved = await saveRegion(tx, {
      ...region, isCustom: true,
      assignedAdminId: admin?.id ?? null,
      assignedAdminName: admin?.name ?? null,
      assignedAdminEmail: admin?.email ?? null,
      assignedAdminPhone: admin?.phone ?? null,
      assignedAt: admin ? new Date().toISOString() : null,
    })
    if (admin) {
      const { id, state, district, name, zone } = saved
      await tx.user.update({
        where: { id: admin.id }, data: { metadata: { ...metadataObject(admin.metadata), assignedRegion: { id, state, district, name, zone } } },
      })
      // An unassigned shelter in the selected region can take the new assignment.
      await tx.gosala.updateMany({
        where: { adminId: null, adminEmail: null, region: { equals: name, mode: "insensitive" } },
        data: { adminId: admin.id, adminEmail: admin.email, adminName: admin.name },
      })
    }
    return saved
  }
  return transaction ? apply(transaction) : runLedgerTx(apply)
}

/**
 * List all Operational Admins with enriched portfolio, region assignment, and banking details
 */
export async function getAllOperationalAdmins(): Promise<
  OperationalAdminSummary[]
> {
  const [users, allGosalas, allBookings, allRegions, payoutAccounts] = await Promise.all([
    prisma.user.findMany({
      where: { role: "OPERATIONS_ADMIN" },
      include: {
        managerAssignments: {
          include: { gosala: true },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.gosala.findMany({ where: { isActive: true } }).catch(() => []),
    prisma.booking
      .findMany({
        select: {
          id: true,
          status: true,
          gosalaId: true,
          gosalaName: true,
          bookingDate: true,
        },
      })
      .catch(() => []),
    getAllOperationalRegions(),
    prisma.payoutAccount.findMany({
      where: { isActive: true, usableFrom: { lte: new Date() } },
      select: { userId: true, holderName: true, accountLast4: true },
      orderBy: { createdAt: "desc" },
    }),
  ])

  return users.map((u) => {
    const meta = metadataObject(u.metadata)

    // Collect all Gaushalas governed by this operational admin
    const userEmail = (u.email || "").toLowerCase().trim()
    const assignedGosalaList = allGosalas.filter((g) => {
      const gMeta = (g.metadata && typeof g.metadata === "object") ? (g.metadata as any) : getGosalaMeta(g.id, g.name)
      const govEmail = (
        g.adminEmail ||
        gMeta.governingAdminEmail ||
        gMeta.adminEmail ||
        ""
      )
        .toLowerCase()
        .trim()
      return (
        (g.adminId && g.adminId === u.id) ||
        (userEmail && govEmail === userEmail)
      )
    })

    const assignedGosalaNames = assignedGosalaList.map((g) => g.name)
    const assignedGosalaIds = new Set(assignedGosalaList.map((g) => g.id))

    // Active bookings under this admin's Gaushala network
    const activeBookings = allBookings.filter(
      (b) =>
        assignedGosalaIds.has(b.gosalaId) ||
        assignedGosalaNames.includes(b.gosalaName),
    )

    // Number of managers under these Gaushalas
    const managerCount = u.managerAssignments?.length || assignedGosalaList.length

    // Assigned region lookup
    let assignedRegion = allRegions.find((r) => r.assignedAdminId === u.id)
    if (!assignedRegion && meta.assignedRegion) {
      assignedRegion = allRegions.find((r) => r.id === meta.assignedRegion?.id)
    }

    const payout = payoutAccounts.find((account) => account.userId === u.id)
    const bankDetails = payout ? {
      accountHolder: payout.holderName,
      bankName: "Wallet payout account",
      accountNumber: payout.accountLast4 ? `****${payout.accountLast4}` : "",
      ifscCode: "",
      isVerified: true,
    } : undefined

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
      department:
        meta.adminData?.department || "Regional Gaushala Operations Hub",
      designation:
        meta.adminData?.designation || "Regional Operations Officer",
      createdAt: u.createdAt.toISOString(),
      isFree: !assignedRegion && assignedGosalaList.length === 0,
    }
  })
}

/**
 * Toggle active / deactivated status of an Operational Admin
 */
export async function toggleOperationalAdminStatus(
  adminId: string,
  isActive: boolean,
): Promise<{ ok: boolean; adminId: string; isActive: boolean }> {
  const admin = await prisma.user.findUnique({ where: { id: adminId } })
  if (!admin) {
    throw new Error(`Operational Admin ${adminId} not found`)
  }

  const updated = await prisma.user.update({
    where: { id: adminId },
    data: { isActive },
  })

  return { ok: true, adminId: updated.id, isActive: updated.isActive }
}

/**
 * Create a new Operational Admin with full Banking Details & optional region appointment
 */
export async function createOperationalAdmin(
  payload: {
    name: string
    email: string
    phone: string
    password?: string
    designation?: string
    department?: string
    bankDetails?: OperationalAdminBankDetails
    assignedRegionId?: string
  },
  operator?: any,
): Promise<OperationalAdminSummary> {
  const session = await adminCreateUser(
    {
      name: payload.name,
      email: payload.email,
      phone: payload.phone,
      role: "admin",
      password: payload.password,
    },
    operator,
  )

  const userId = session.user.id
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } })
  await prisma.user.update({
    where: { id: userId },
    data: { metadata: {
      ...metadataObject(user.metadata),
      adminData: {
        adminId: session.user.uniqueId,
        designation: payload.designation || "Regional Operations Officer",
        department: payload.department || "Regional Gaushala Operations Hub",
        authorityLevel: "OPERATIONS_ADMIN",
      },
    } },
  })

  // If a region was selected, assign it immediately
  let assignedRegion: OperationalRegion | null = null
  if (payload.assignedRegionId) {
    assignedRegion = await assignRegionAdmin(payload.assignedRegionId, userId)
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
    createdAt: new Date().toISOString(),
    isFree: !assignedRegion,
  }
}

/**
 * ATOMIC DATA MIGRATION:
 * Migrates all Gaushalas, Managers, active Bookings, and Regional Hubs
 * from Old Operational Admin -> New Operational Admin.
 * Handles banking details handover, separation clauses, and audit certificate logging.
 */
export async function executeDataMigration(
  payload: {
    sourceAdminId: string
    targetAdminId: string
    deactivateSource?: boolean
    transferRegion?: boolean
    targetBankDetails?: OperationalAdminBankDetails
    notes?: string
  },
  operator?: any,
): Promise<{ ok: boolean; certificate: DataMigrationRecord }> {
  const { sourceAdminId, targetAdminId } = payload
  if (!sourceAdminId || !targetAdminId || sourceAdminId === targetAdminId) {
    throw new Error("Choose two different Operations Admins")
  }
  return runLedgerTx(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id IN (${sourceAdminId}, ${targetAdminId}) ORDER BY id FOR UPDATE`
    const [source, target] = await Promise.all([
      tx.user.findUnique({ where: { id: sourceAdminId } }),
      tx.user.findUnique({ where: { id: targetAdminId } }),
    ])
    if (source?.role !== "OPERATIONS_ADMIN" || target?.role !== "OPERATIONS_ADMIN" || !target.isActive) {
      throw new Error("Choose a valid source and an active Operations Admin as the target")
    }
    const sourceRegion = (await getAllOperationalRegions(tx)).find((row) => row.assignedAdminId === source.id)
    const transferRegion = payload.transferRegion !== false && Boolean(sourceRegion)
    const gosalas = await tx.gosala.findMany({
      where: { OR: [{ adminId: source.id }, { adminId: null, adminEmail: { equals: source.email, mode: "insensitive" } }] },
    })
    if (!gosalas.length && !transferRegion) throw new Error("The source admin has no portfolio to transfer")
    for (const gosala of gosalas) {
      const meta = metadataObject(gosala.metadata)
      const acting = meta.isActingManager && (!meta.managerId || meta.managerId === source.id)
      await tx.gosala.update({
        where: { id: gosala.id, updatedAt: gosala.updatedAt },
        data: {
          adminId: target.id, adminEmail: target.email, adminName: target.name,
          metadata: {
            ...meta, adminId: target.id, adminName: target.name, adminEmail: target.email,
            governingAdminName: target.name, governingAdminEmail: target.email, governingAdminRole: "admin",
            ...(acting ? { managerId: target.id, managerName: `${target.name} (Acting Manager)` } : {}),
          },
        },
      })
    }
    const gosalaIds = gosalas.map((row) => row.id)
    const [transferredManagersCount, transferredBookingsCount, payout] = await Promise.all([
      tx.gosalaManagerAssignment.count({ where: { gosalaId: { in: gosalaIds } } }),
      tx.booking.count({ where: { gosalaId: { in: gosalaIds } } }),
      tx.payoutAccount.findFirst({ where: { userId: target.id, isActive: true, usableFrom: { lte: new Date() } } }),
    ])
    if (transferRegion && sourceRegion) await assignRegionAdmin(sourceRegion.id, target.id, tx)
    const sourceDeactivated = payload.deactivateSource !== false
    if (sourceDeactivated) await tx.user.update({ where: { id: source.id }, data: { isActive: false } })

    const certificate: DataMigrationRecord = {
      id: `MIG-${crypto.randomUUID()}`, timestamp: new Date().toISOString(),
      sourceAdminId: source.id, sourceAdminName: source.name, sourceAdminEmail: source.email,
      targetAdminId: target.id, targetAdminName: target.name, targetAdminEmail: target.email,
      ...(transferRegion && sourceRegion ? { regionId: sourceRegion.id } : {}),
      regionName: transferRegion && sourceRegion ? sourceRegion.name : "Gaushala portfolio",
      transferredGosalas: gosalas.map((row) => row.name),
      transferredManagersCount, transferredBookingsCount, sourceDeactivated,
      bankingHandoverStatus: payout ? "COMPLETED" : "PENDING_VERIFICATION",
      targetBankDetailsSummary: payout?.accountLast4 ? `Account ending in ${payout.accountLast4}` : payout ? "Wallet payout account" : "Wallet payout account pending",
      operatorRole: operator?.role || "super_admin", operatorName: operator?.name || "Super Admin",
      notes: payload.notes,
    }
    await tx.operationalMigrationRecord.create({ data: { id: certificate.id, data: JSON.parse(JSON.stringify(certificate)) } })
    return { ok: true, certificate }
  })
}

export async function getMigrationHistory(): Promise<DataMigrationRecord[]> {
  const rows = await prisma.operationalMigrationRecord.findMany({ orderBy: { createdAt: "desc" } })
  const ids = new Set(rows.map((row) => row.id))
  const legacy = readLegacyFile<DataMigrationRecord>(MIGRATION_HISTORY_FILE).filter((row) => !ids.has(row.id))
  return [...rows.map((row) => row.data as unknown as DataMigrationRecord), ...legacy]
}
