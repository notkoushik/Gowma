import { prisma } from "./prisma.ts"

export interface UserRichMeta {
  customerData?: {
    address?: string
    city?: string
    aadhaarNumber?: string
    preferredCeremony?: string
    gotra?: string
    familyMembers?: string
    specialNotes?: string
    totalBookings?: number
    memberSince?: string
  }
  driverData?: {
    driverId?: string
    vehicleNumber?: string
    vehicleType?: string
    licenseNumber?: string
    gosalaBase?: string
    status?: "Available" | "On Duty" | "Off Duty" | string
    rating?: number
    totalTrips?: number
    phone?: string
  }
  managerData?: {
    managerId?: string
    gosala?: string
    region?: string
    dailySevaCeiling?: number
    restingBufferMin?: number
    assignedGosalas?: string[]
  }
  adminData?: {
    adminId?: string
    designation?: string
    department?: string
    authorityLevel?: string
    treasuryClearanceLevel?: string
  }
  bankDetails?: {
    accountHolder?: string
    bankName?: string
    accountNumber?: string
    ifscCode?: string
    upiId?: string
    branchName?: string
    isVerified?: boolean
  }
  assignedRegion?: {
    id?: string
    state?: string
    district?: string
    name?: string
    zone?: string
  }
  migrationHistory?: Array<{
    id: string
    timestamp: string
    type: "SOURCE" | "TARGET"
    otherAdminId: string
    otherAdminName: string
    regionName: string
    transferredGaushalasCount: number
    transferredManagersCount: number
    transferredBookingsCount: number
    operator: string
    notes?: string
  }>
}

// In-memory cache backed by PostgreSQL `users.metadata`
let metaStore: Record<string, UserRichMeta> = {}
let isInitialized = false

async function initMetaStore() {
  if (isInitialized) return
  try {
    const users = await prisma.user.findMany({
      select: { id: true, email: true, metadata: true }
    })
    for (const u of users) {
      if (u.metadata && typeof u.metadata === "object") {
        const { password: _discardedPassword, ...safeMeta } = u.metadata as Record<string, unknown>
        if (u.id) metaStore[u.id.toLowerCase()] = safeMeta as UserRichMeta
        if (u.email) metaStore[u.email.toLowerCase()] = safeMeta as UserRichMeta
      }
    }
    isInitialized = true
  } catch (err) {
    console.warn("[userMeta] Could not preload users metadata from DB:", (err as any)?.message)
  }
}

// Trigger initial load asynchronously
initMetaStore().catch(() => {})

export function getUserMeta(identifier: string): UserRichMeta {
  if (!identifier) return {}
  const key = identifier.trim().toLowerCase()
  const { password: _discardedPassword, ...safeMeta } = (metaStore[key] || {}) as UserRichMeta & { password?: string }
  return safeMeta
}

export function saveUserMeta(identifier: string, patch: Partial<UserRichMeta>) {
  if (!identifier) return
  const key = identifier.trim().toLowerCase()
  const { password: _discardedPassword, ...existing } = (metaStore[key] || {}) as UserRichMeta & { password?: string }
  const { password: _ignoredPassword, ...safePatch } = patch as Partial<UserRichMeta> & { password?: string }
  const updated: UserRichMeta = {
    ...existing,
    ...safePatch,
    customerData: safePatch.customerData
      ? { ...(existing.customerData || {}), ...safePatch.customerData }
      : existing.customerData,
    driverData: safePatch.driverData
      ? { ...(existing.driverData || {}), ...safePatch.driverData }
      : existing.driverData,
    managerData: safePatch.managerData
      ? { ...(existing.managerData || {}), ...safePatch.managerData }
      : existing.managerData,
    adminData: safePatch.adminData
      ? { ...(existing.adminData || {}), ...safePatch.adminData }
      : existing.adminData,
    bankDetails: safePatch.bankDetails
      ? { ...(existing.bankDetails || {}), ...safePatch.bankDetails }
      : existing.bankDetails,
    assignedRegion: safePatch.assignedRegion !== undefined
      ? safePatch.assignedRegion
      : existing.assignedRegion,
    migrationHistory: safePatch.migrationHistory !== undefined
      ? safePatch.migrationHistory
      : existing.migrationHistory,
  }

  metaStore[key] = updated

  // Asynchronously persist to PostgreSQL
  prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: identifier, mode: "insensitive" } },
        { id: identifier }
      ]
    }
  }).then(async (user) => {
    if (user) {
      metaStore[user.id.toLowerCase()] = updated
      if (user.email) metaStore[user.email.toLowerCase()] = updated
      await prisma.user.update({
        where: { id: user.id },
        data: { metadata: updated as any }
      })
    }
  }).catch((err) => {
    console.error(`[userMeta] Failed to persist metadata to DB for ${identifier}:`, err.message)
  })
}

export function deleteUserMeta(identifier: string) {
  if (!identifier) return
  const key = identifier.trim().toLowerCase()
  delete metaStore[key]

  prisma.user.findFirst({
    where: {
      OR: [
        { email: { equals: identifier, mode: "insensitive" } },
        { id: identifier }
      ]
    }
  }).then(async (user) => {
    if (user) {
      delete metaStore[user.id.toLowerCase()]
      if (user.email) delete metaStore[user.email.toLowerCase()]
      await prisma.user.update({
        where: { id: user.id },
        data: { metadata: {} }
      })
    }
  }).catch(() => {})
}

export const setUserMeta = saveUserMeta
