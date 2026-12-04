import { prisma } from "./prisma.ts"
import { wsHub } from "./ws/hub.ts"
import { getGosalaMeta, saveGosalaMeta, deleteGosalaMeta, sanitizeGosalaMeta } from "./gosalaMeta.ts"
import { animalType, animalMetadata, canScheduleAnimal, findAnimal, metadataObject, serializeAnimal } from "./services/animalRecords.ts"
import { getUserMeta } from "./userMeta.ts"
import type { GpsTickPayload } from "./ws/types.ts"
import type {
  Booking,
  BookingStatus,
  GosalaManager,
  PricingConfig,
  Settlement,
} from "./types.ts"
import { getScheduleStatus } from "./services/payoutEngine.ts"
import { updateCachedPricingConfig } from "./services/pricingService.ts"
import { issueQuote, verifyQuote } from "./services/quoteService.ts"
import crypto from "node:crypto"
import { createPaymentOrder, verifyCapturedPayment, verifyWebhookSignature } from "./services/razorpayService.ts"
import {
  getOrCreateWallet,
  getWalletBalance,
  creditWallet,
  debitWallet,
  getWalletTransactions,
} from "./services/walletService.ts"
import {
  getAuthUserFromHeader,
  authenticateOrResolveUser,
  authenticateAdminUser,
  checkAdminRateLimit,
  recordAdminLoginAttempt,
  getDirectoryAccounts,
  registerUser,
  adminCreateUser,
  generateGuaranteedUniqueId,
  getAllUsers,
  updateUser,
  deleteUser,
  archiveAccount,
  switchUserContext,
} from "./auth/authService.ts"
import {
  requestPasswordResetOtp,
  verifyOtpAndGenerateResetToken,
  resetPasswordWithToken,
} from "./services/otpService.ts"
import { sendOtpEmail } from "./services/resendService.ts"
import { bookingInfo, messages, notifyGosalaTeam, notifyUsers } from "./services/notifyService.ts"
import { canUseLiveTracking, canAccessBooking } from "./auth/authorization.ts"
import {
  getAllOperationalHubs,
  createOperationalHub,
  findNearestOperationalHub,
} from "./services/hubService.ts"
import {
  getAllOperationalRegions,
  createOperationalRegion,
  assignRegionAdmin,
  getAllOperationalAdmins,
  toggleOperationalAdminStatus,
  createOperationalAdmin,
  executeDataMigration,
  getMigrationHistory,
} from "./services/regionalService.ts"
import {
  searchGooglePlacesApi,
  resolveGoogleMapsLinkOrCoords,
} from "./services/googlePlacesService.ts"
import { hashPassword, isPasswordHash } from "./auth/password.ts"
import { gosalasFor, handleWalletRoutes } from "./walletRoutes.ts"
import {
  DEFAULT_PLATFORM_BP,
  getManagerBpFor,
  getPlatformBpFor,
  getWalletConfig,
  isFixedCommission,
  recordBookingPayment,
  setPlatformBp,
  validateManagerBp,
} from "./services/settlementService.ts"
import { LedgerError, runLedgerTx, type Tx } from "./services/ledgerService.ts"
import { getOrFetchRoadRoute } from "./routingService.ts"
import type { JwtPayload } from "./auth/jwt.ts"

type HandlerResponse = {
  status: number
  body: any
}

async function canManageCustodian(actor: JwtPayload | null, managerId: string) {
  if (actor?.role === "super_admin") return true
  if (actor?.role !== "admin") return false
  const [portfolio, assignments] = await Promise.all([
    gosalasFor(actor),
    prisma.gosalaManagerAssignment.findMany({ where: { userId: managerId }, select: { gosalaId: true } }),
  ])
  const ids = new Set(portfolio.map((g) => g.id))
  return assignments.length > 0 && assignments.every((assignment) => ids.has(assignment.gosalaId))
}

async function canOperateBooking(actor: JwtPayload | null, booking: { gosalaId: string; driverId: string | null }) {
  if (actor?.role === "super_admin") return true
  if (actor?.role === "driver") return booking.driverId === actor.userId
  if (actor?.role !== "admin" && actor?.role !== "manager") return false
  return (await gosalasFor(actor)).some((g) => g.id === booking.gosalaId)
}

const driverLiveLocations = new Map<string, any>()


function parseUrl(url: string) {
  const [rawPath, search] = (url || "").split("?")
  let pathname = rawPath || "/"
  if (!pathname.startsWith("/")) pathname = "/" + pathname
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.replace(/\/+$/, "")
  }
  const query = new URLSearchParams(search || "")
  return { pathname, query }
}

function toMinutes(t: string): number {
  if (!t) return 0
  const clean = t.trim().toUpperCase()
  const isPM = clean.endsWith("PM")
  const isAM = clean.endsWith("AM")
  const raw = clean.replace(/[A-Z]/g, "").trim()
  const [hStr, mStr] = raw.split(":")
  let h = parseInt(hStr, 10) || 0
  const m = parseInt(mStr, 10) || 0
  if (isPM && h < 12) h += 12
  if (isAM && h === 12) h = 0
  return h * 60 + m
}

function validSlotTime(time: unknown, duration: number) {
  if (typeof time !== "string" || !/^(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[AP]M)?$/i.test(time)) return false
  if (/[AP]M$/i.test(time) && (parseInt(time, 10) < 1 || parseInt(time, 10) > 12)) return false
  return Number.isInteger(duration) && duration > 0 && duration <= 480 && toMinutes(time) + duration <= 1440
}

async function checkAnimalSlot(
  db: Tx,
  animalId: string,
  dates: string[],
  startTime: string,
  duration: number,
  customerId?: string,
) {
  const animal = await db.animal.findUnique({ where: { id: animalId }, include: { gosala: true } })
  if (!animal || !animal.gosala.isActive || !canScheduleAnimal(animal)) {
    return { available: false, status: "Blocked", reason: "Animal is unavailable for booking" }
  }
  const start = toMinutes(startTime)
  const end = start + duration
  const [blocks, holds, bookings, pricing] = await Promise.all([
    db.animalScheduleBlock.findMany({ where: { animalId, date: { in: dates } } }),
    db.temporarySlotHold.findMany({ where: { animalId, date: { in: dates }, status: "ACTIVE", expiresAt: { gt: new Date() } } }),
    db.booking.findMany({ where: { animalId, bookingDate: { in: dates }, status: { notIn: ["REJECTED", "CANCELLED"] } } }),
    db.masterPricingConfig.findFirst({ select: { bufferMin: true } }),
  ])
  const overlaps = (from: number, until: number) => start < until && end > from
  const block = blocks.find((row) => overlaps(toMinutes(row.timeSlot), toMinutes(row.timeSlot) + 60))
  if (block) return { available: false, status: "Blocked", reason: block.reason || "This slot is blocked for animal welfare" }
  const hold = holds.find((row) => (!customerId || row.customerId !== customerId) &&
    overlaps(toMinutes(row.startTime), toMinutes(row.startTime) + row.durationMin))
  if (hold) return { available: false, status: "Held", reason: "This slot is already held by another devotee" }

  const welfare = serializeAnimal(animal)
  if (bookings.length >= welfare.maxDailyTrips) {
    return { available: false, status: "Blocked", reason: "The animal has reached its daily welfare limit" }
  }
  const booking = bookings.find((row) => overlaps(toMinutes(row.startTime), toMinutes(row.endTime)))
  if (booking) return { available: false, status: "Booked", reason: "This slot is already booked" }
  const buffered = bookings.some((row) => overlaps(toMinutes(row.startTime) - (pricing?.bufferMin ?? 30),
    toMinutes(row.endTime) + welfare.cooldownMinutes))
  if (buffered) return { available: false, status: "Buffer", reason: "The animal needs preparation or rest time between bookings" }
  return { available: true, status: "Available" }
}

function toFrontendStatus(s: string): BookingStatus {
  switch (s) {
    case "PAYMENT_VERIFIED":
      return "Payment Verified"
    case "MANAGER_REVIEW":
      return "Manager Review"
    case "MANAGER_CONFIRMED":
      return "Manager Confirmed"
    case "ADMIN_REVIEW":
      return "Admin Review"
    case "CONFIRMED":
      return "Confirmed"
    case "IN_SERVICE":
      return "In Service"
    case "COMPLETED":
      return "Completed"
    case "REJECTED":
    case "DECLINED":
      return "Rejected"
    case "CANCELLED":
      return "Cancelled"
    case "REFUNDED":
      return "Refunded"
    default:
      return s as BookingStatus
  }
}

function toPrismaStatus(s: string): any {
  switch (s) {
    case "Payment Verified":
      return "PAYMENT_VERIFIED"
    case "Manager Review":
      return "MANAGER_REVIEW"
    case "Manager Confirmed":
      return "MANAGER_CONFIRMED"
    case "Admin Review":
      return "ADMIN_REVIEW"
    case "Confirmed":
      return "CONFIRMED"
    case "In Service":
      return "IN_SERVICE"
    case "Completed":
      return "COMPLETED"
    case "Rejected":
      return "REJECTED"
    case "Cancelled":
      return "CANCELLED"
    default:
      return s
  }
}

function normalizeDateStr(d: any): string {
  if (!d) return ""
  if (d instanceof Date) {
    return d.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    })
  }
  const s = String(d).trim()
  const match = s.match(/^0*(\d+)[-\s]+([A-Za-z]+)[-\s]+(\d{4})$/)
  if (match) {
    return `${parseInt(match[1], 10)} ${match[2]} ${match[3]}`
  }
  const parts = s.split(/[\s-]+/)
  if (parts.length === 3) {
    const day = parseInt(parts[0], 10)
    if (!isNaN(day)) return `${day} ${parts[1]} ${parts[2]}`
  }
  return s
}

function expandDateCandidates(input: any): string[] {
  if (!input) return []
  const s = String(input).replace(/\+/g, " ").trim()
  const set = new Set<string>([s])
  const normalized = normalizeDateStr(s)
  if (normalized) set.add(normalized)

  const parsed = new Date(s)
  if (!isNaN(parsed.getTime())) {
    const yyyy = parsed.getFullYear()
    const mm = String(parsed.getMonth() + 1).padStart(2, "0")
    const dd = String(parsed.getDate()).padStart(2, "0")
    const d = parsed.getDate()
    const shortMonth = parsed.toLocaleString("en-US", { month: "short" })

    set.add(`${yyyy}-${mm}-${dd}`)
    set.add(`${yyyy} ${mm} ${dd}`)
    set.add(`${d} ${shortMonth} ${yyyy}`)
    set.add(`${dd} ${shortMonth} ${yyyy}`)
    set.add(`${d}-${shortMonth}-${yyyy}`)
    set.add(`${dd}-${shortMonth}-${yyyy}`)
    set.add(`${dd}/${mm}/${yyyy}`)
    set.add(`${d}/${mm}/${yyyy}`)
  }
  return Array.from(set).filter(Boolean)
}

function extractBookingCoords(b: any): { lat: number; lng: number } {
  if (typeof b?.customerLat === "number" && !isNaN(b.customerLat) && b.customerLat !== 0) {
    return {
      lat: b.customerLat,
      lng: typeof b.customerLng === "number" && !isNaN(b.customerLng) && b.customerLng !== 0 ? b.customerLng : 78.3772,
    }
  }
  if (typeof b?.venueLat === "number" && !isNaN(b.venueLat) && b.venueLat !== 0) {
    return {
      lat: b.venueLat,
      lng: typeof b.venueLng === "number" && !isNaN(b.venueLng) && b.venueLng !== 0 ? b.venueLng : 78.3772,
    }
  }
  const addr = String(b?.address || "")
  const match =
    addr.match(/[?&]q=(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/) ||
    addr.match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/)
  if (match) {
    const parsedLat = parseFloat(match[1])
    const parsedLng = parseFloat(match[2])
    if (!isNaN(parsedLat) && !isNaN(parsedLng)) {
      return { lat: parsedLat, lng: parsedLng }
    }
  }
  return { lat: 17.4435, lng: 78.3772 }
}

function formatBooking(b: any, includeHandoverOtp = false): Booking {
  const mgrApproval = b.auditTrails?.find(
    (a: any) =>
      a.action === "MANAGER_CONFIRMED" || a.action === "MANAGER_REJECTED",
  )
  const admApproval = b.auditTrails?.find(
    (a: any) =>
      a.action === "ADMIN_CONFIRMED" || a.action === "ADMIN_REJECTED",
  )

  return {
    id: b.id,
    customer: b.customerName || b.customer,
    phone: b.customerPhone || b.phone,
    gosala: b.gosalaName || b.gosala,
    animal: b.animalName || b.animal,
    animalType:
      b.animalType === "COW" || b.animalType === "Cow"
        ? "Cow"
        : b.animalType === "BULL" || b.animalType === "Bull"
          ? "Bull"
          : "Calf",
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
    managerRemark: b.managerRemark || undefined,
    adminRemark: b.adminRemark || undefined,
    freeKmSnapshot: b.freeKmSnapshot,
    perKmSnapshot: b.perKmSnapshot,
    extraUnitRateSnapshot: b.extraUnitRateSnapshot,
    commissionSnapshot: b.commissionSnapshot,
    // Complete Booker & Devotee Identity Snapshot
    customerEmail:
      (b as any).customerEmail ||
      b.customer?.email ||
      `${(b.customerName || b.customer || "devotee").toLowerCase().replace(/\s+/g, ".")}@gmail.com`,
    aadhaarNumber: (b as any).aadhaarNumber || "XXXX-XXXX-4912",
    aadhaarVerified: (b as any).aadhaarVerified ?? true,
    devoteeGotra: (b as any).devoteeGotra || "Kashyapa",
    devoteeFamilyMembers:
      (b as any).devoteeFamilyMembers || "Ananya (Self), Rajesh (Husband)",
    ritualPurpose:
      (b as any).ritualPurpose || "Griha Pravesh & Kamadhenu Puja",
    specialInstructions:
      (b as any).specialInstructions ||
      "Ground-floor portico ready, clean water bucket and sacred green grass feeding protocol.",
    devoteeSince:
      (b as any).devoteeSince ||
      (b.customer?.createdAt
        ? new Date(b.customer.createdAt).toLocaleDateString("en-IN", {
            month: "short",
            year: "numeric",
          })
        : "Aug 2024"),
    // Operations Admin Portfolio Governance
    governingAdminName:
      (b as any).governingAdminName ||
      getGosalaMeta("", b.gosalaName || b.gosala)?.governingAdminName ||
      "",
    governingAdminEmail:
      (b as any).governingAdminEmail ||
      getGosalaMeta("", b.gosalaName || b.gosala)?.governingAdminEmail ||
      "",
    // Dynamic Customer Animal Received & Handover OTP Security
    handoverOtp: includeHandoverOtp ? b.handoverOtp ?? undefined : undefined,
    handoverOtpVerified: Boolean((b as any).handoverOtpVerified),
    handoverOtpVerifiedAt: (b as any).handoverOtpVerifiedAt
      ? new Date((b as any).handoverOtpVerifiedAt).toLocaleString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : undefined,
    // Rich Swiggy/Uber Driver Profile & Vehicle Specs
    driverPhone: (b as any).driverPhone || b.driver?.phone || "+91 98201 55432",
    driverVehiclePlate: (b as any).driverVehiclePlate || "TS 09 UA 1088",
    driverVehicleModel: (b as any).driverVehicleModel || "Tata 407 (Hydraulic Cattle Van)",
    driverRating: (b as any).driverRating || 4.92,
    driverTotalTrips: (b as any).driverTotalTrips || 1280,
    driverAvatar: (b as any).driverAvatar || undefined,
    createdAt: b.createdAt
      ? new Date(b.createdAt).toLocaleString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : undefined,
    managerApproval: mgrApproval
      ? {
          userId: mgrApproval.actorId,
          name: mgrApproval.actorName,
          timestamp: new Date(mgrApproval.createdAt).toLocaleString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }),
          remark: mgrApproval.remark,
          isActingManager: mgrApproval.actorRole === "OPERATIONS_ADMIN" || mgrApproval.actorRole === "SUPER_ADMIN",
          actorRole: mgrApproval.actorRole,
        }
      : undefined,
    adminApproval: admApproval
      ? {
          userId: admApproval.actorId,
          name: admApproval.actorName,
          timestamp: new Date(admApproval.createdAt).toLocaleString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }),
          remark: admApproval.remark,
          actorRole: admApproval.actorRole,
        }
      : undefined,
    paymentProvider: b.paymentProvider || "RAZORPAY",
    paymentOrderId: b.paymentOrderId || undefined,
    paymentId: b.paymentId || undefined,
    walletTxId: b.walletTxId || undefined,
    // Exact Devotee GPS Coordinates and Offerings Items
    customerLat: extractBookingCoords(b).lat,
    customerLng: extractBookingCoords(b).lng,
    selectedAddons: (b as any).selectedAddons ?? [],
    bovineHandedOver: Boolean(
      (b as any).bovineHandedOver ||
      b.auditTrails?.some(
        (a: any) =>
          a.action === "BOVINE_HANDED_OVER" ||
          (a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")),
      ) ||
      (typeof b.driverStage === "number" && b.driverStage >= 2) ||
      b.status === "IN_SERVICE" ||
      b.status === "In Service",
    ),
    bovineHandedOverAt: (b as any).bovineHandedOverAt
      ? new Date((b as any).bovineHandedOverAt).toLocaleString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : b.auditTrails?.find(
            (a: any) =>
              a.action === "BOVINE_HANDED_OVER" ||
              (a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")),
          )
        ? new Date(
            b.auditTrails.find(
              (a: any) =>
                a.action === "BOVINE_HANDED_OVER" ||
                (a.action === "STAGE_ADVANCED" && a.remark?.toLowerCase().includes("handed over")),
            ).createdAt,
          ).toLocaleString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })
        : undefined,
  }
}

function formatManagerUser(user: any): GosalaManager {
  const formattedMgrId = user.uniqueId || (user.id.startsWith("MGR-")
    ? user.id
    : user.id.startsWith("USER-MGR-")
      ? `MGR-${user.id.replace("USER-MGR-", "")}`
      : user.id.startsWith("USER-")
        ? `MGR-${user.id.replace("USER-", "")}`
        : `MGR-${user.id.slice(0, 8)}`)

  const assignments = (user.managerAssignments || []).filter((row: any) => row.gosala?.isActive)
  const assignedGosalas: string[] = assignments
    .map((a: any) => a.gosala?.name)
    .filter(Boolean)
  const assignedGosalaIds: string[] = assignments
    .map((a: any) => a.gosala?.id)
    .filter(Boolean)
  const primaryGosala = assignedGosalas[0] || "Unassigned"
  const primaryRegion =
    assignments[0]?.region ||
    assignments[0]?.gosala?.region ||
    "Operational Hub"

  let totalAnimals = 0
  for (const a of assignments) {
    if (a.gosala?.animals) {
      totalAnimals += a.gosala.animals.length
    }
  }

  const firstAssignedAt = assignments[0]?.assignedAt || user.createdAt
  const meta = getUserMeta(user.email || user.id)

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
    status: (user.isActive ? "Active" : "Inactive") as "Active" | "Inactive",
    assignedDate: new Date(firstAssignedAt).toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
    animalsCount: totalAnimals,
  }
}

function formatManager(a: any): GosalaManager {
  if (a.user) {
    return formatManagerUser(a.user)
  }
  return {
    id: a.id?.startsWith("MGR-") ? a.id : `MGR-${a.id?.slice(0, 4) || "001"}`,
    name: a.name || "Gaushala Manager",
    email: a.email || "manager@gosala.org",
    phone: a.phone || "+91 98000 00000",
    gosala: a.gosala?.name || a.gosala || "Unassigned",
    gosalas: a.gosalas || (a.gosala?.name ? [a.gosala.name] : []),
    region: a.region || "Operational Hub",
    status: (a.status as "Active" | "Inactive") || "Active",
    assignedDate: new Date().toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
    animalsCount: a.animalsCount || 0,
  }
}

function formatSettlement(s: any): Settlement {
  const statusMap: Record<string, Settlement["status"]> = {
    PENDING: "Pending",
    APPROVED: "Approved",
    PROCESSING: "Processing",
    PAID: "Paid",
    FAILED: "Failed",
  }
  return {
    gosala: s.gosalaName,
    bookings: s.bookingsCount,
    gross: s.grossAmount,
    commissionPct: s.commissionPct,
    status: statusMap[s.status] || "Pending",
    batch: s.batch,
  }
}

export async function handleApiRequest(
  method: string,
  rawUrl: string,
  rawBody: string,
  headers?: any,
): Promise<HandlerResponse | null> {
  const { pathname, query } = parseUrl(rawUrl)
  if (!pathname.startsWith("/api/")) return null

  const authUser = getAuthUserFromHeader(headers?.authorization || headers?.Authorization)
  if (authUser) {
    const rawR = (authUser.role || "").toLowerCase().trim()
    const rawDbR = (authUser.dbRole || "").toLowerCase().trim()
    if (rawR === "gosala_manager" || rawDbR === "gosala_manager") {
      authUser.role = "manager"
      if (!authUser.dbRole) (authUser as any).dbRole = "GOSALA_MANAGER"
    } else if (rawR === "operations_admin" || rawDbR === "operations_admin") {
      authUser.role = "admin"
      if (!authUser.dbRole) (authUser as any).dbRole = "OPERATIONS_ADMIN"
    } else if (rawR === "super_admin" || rawDbR === "super_admin") {
      authUser.role = "super_admin"
      if (!authUser.dbRole) (authUser as any).dbRole = "SUPER_ADMIN"
    }
  }

  // Every API route is private by default. Keep only the minimum bootstrap
  // endpoints public; individual mutation groups add stricter role checks below.
  const isPublicRoute =
    (method === "POST" && (
      pathname === "/api/auth/login" ||
      pathname === "/api/auth/admin-login" ||
      pathname === "/api/auth/register" ||
      pathname === "/api/auth/forgot-password" ||
      pathname === "/api/auth/verify-otp" ||
      pathname === "/api/auth/reset-password" ||
      pathname === "/api/payments/webhook" ||
      pathname === "/api/webhooks/razorpayx" ||
      pathname === "/api/jobs/settlement-maturity" ||
      pathname === "/api/places/resolve-link"
    )) ||
    (method === "GET" && (
      pathname === "/api/jobs/settlement-maturity" ||
      pathname === "/api/health" ||
      pathname === "/api/hubs" ||
      pathname === "/api/regions" ||
      pathname === "/api/places/search" ||
      pathname === "/api/animals" ||
      pathname === "/api/gosalas" ||
      pathname === "/api/vets" ||
      pathname === "/api/pricing-config" ||
      pathname === "/api/pricing/config" ||
      pathname === "/api/availability" ||
      pathname === "/api/settlements/schedule"
    ))
  if (!isPublicRoute && !authUser) {
    return { status: 401, body: { ok: false, error: "Authentication required" } }
  }

  const requireRole = (...roles: string[]): HandlerResponse | null => {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Authentication required" } }
    }
    const userRole = (authUser.role || "").toLowerCase()
    const userDbRole = (authUser.dbRole || "").toLowerCase()
    const isAllowed = roles.some((target) => {
      const t = target.toLowerCase()
      return (
        userRole === t ||
        userDbRole === t ||
        (t === "manager" && (userDbRole === "gosala_manager" || userRole === "manager" || userRole === "gosala_manager")) ||
        (t === "admin" && (userDbRole === "operations_admin" || userRole === "admin" || userRole === "operations_admin")) ||
        (t === "super_admin" && (userDbRole === "super_admin" || userRole === "super_admin")) ||
        (t === "customer" && (userDbRole === "customer" || userRole === "customer")) ||
        (t === "driver" && (userDbRole === "driver" || userRole === "driver"))
      )
    })
    return isAllowed
      ? null
      : { status: 403, body: { ok: false, error: "Insufficient privileges" } }
  }

  if (pathname.startsWith("/api/managers/") || pathname === "/api/managers") {
    const denied = method === "GET" ? requireRole("super_admin", "admin", "manager") : requireRole("super_admin", "admin")
    if (denied) return denied
  }

  // Commission wallet: settlements, split policy, payout accounts and withdrawals
  const walletResponse = await handleWalletRoutes({ method, pathname, query, rawBody, headers, authUser })
  if (walletResponse) return walletResponse

  if (
    (method === "POST" && pathname === "/api/hold") ||
    (method === "POST" && pathname === "/api/hold/release") ||
    (method === "POST" && pathname === "/api/bookings")
  ) {
    const denied = requireRole("customer", "admin", "super_admin")
    if (denied) return denied
  }

  if (
    pathname.startsWith("/api/operational-admins") ||
    (method === "POST" && pathname.startsWith("/api/regions")) ||
    (method === "GET" && pathname === "/api/debug/email-status")
  ) {
    const denied = requireRole("super_admin")
    if (denied) return denied
  }

  if (method === "GET" && pathname === "/api/auth/accounts") {
    const denied = requireRole("super_admin", "admin")
    if (denied) return denied
  }

  if ((method === "PUT" || method === "DELETE") && /^\/api\/users\/[^/]+$/.test(pathname)) {
    const denied = requireRole("super_admin")
    if (denied) return denied
  }

  if (
    ((method === "PUT" || method === "PATCH") &&
      (pathname === "/api/pricing-config" || pathname === "/api/pricing/config")) ||
    (method === "POST" && pathname.startsWith("/api/settlements/"))
  ) {
    const denied = requireRole("super_admin")
    if (denied) return denied
  }

  if (
    method === "GET" &&
    pathname === "/api/settlements"
  ) {
    const denied = requireRole("super_admin", "admin", "manager")
    if (denied) return denied
  }

  let body: any = {}
  if (typeof rawBody === "string" && rawBody.trim()) {
    try {
      body = JSON.parse(rawBody)
    } catch {
      body = {}
    }
  } else if (rawBody && typeof rawBody === "object") {
    body = rawBody
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {}

  // ----------------- AUTHENTICATION API (JWT) -----------------
  // POST /api/auth/login
  if (method === "POST" && pathname === "/api/auth/login") {
    try {
      const emailOrPhone = body.email || body.phone || body.username || body.emailOrPhone || ""
      const roleHint = body.roleHint || body.role
      if (!emailOrPhone) {
        return { status: 400, body: { ok: false, error: "Email or phone number is required" } }
      }
      const session = await authenticateOrResolveUser(emailOrPhone, roleHint, body.password)
      if (!session) {
        return { status: 401, body: { ok: false, error: "Invalid credentials or user not found" } }
      }
      return { status: 200, body: { ok: true, token: session.token, user: session.user } }
    } catch (err: any) {
      if (err.message?.includes("/admin portal")) {
        return { status: 403, body: { ok: false, error: err.message, requiresAdminPortal: true } }
      }
      const isAuthErr = err.message?.toLowerCase().includes("password") || err.message?.toLowerCase().includes("invalid") || err.message?.toLowerCase().includes("unauthorized")
      return { status: isAuthErr ? 401 : 500, body: { ok: false, error: err.message || "Authentication failed" } }
    }
  }

  // POST /api/auth/admin-login (Isolated Super Admin & Operations Admin Gateway)
  if (method === "POST" && pathname === "/api/auth/admin-login") {
    const clientIp = (headers?.["x-forwarded-for"] as string) || "127.0.0.1"
    try {
      const emailOrPhone = body.email || body.phone || body.username || body.emailOrPhone || ""
      if (!emailOrPhone) {
        return { status: 400, body: { ok: false, error: "Administrative email, phone, or ID is required" } }
      }
      checkAdminRateLimit(clientIp)
      const session = await authenticateAdminUser(emailOrPhone, body.password)
      recordAdminLoginAttempt(clientIp, true)
      console.log(`[ADMIN SECURITY AUDIT] Successful login for ${session.user.email} (${session.user.role}) from ${clientIp}`)
      return { status: 200, body: { ok: true, token: session.token, user: session.user } }
    } catch (err: any) {
      recordAdminLoginAttempt(clientIp, false)
      console.warn(`[ADMIN SECURITY AUDIT] Failed login from ${clientIp}: ${err.message}`)
      const isAccessDenied = err.message?.includes("Access Denied")
      const isRateLimit = err.message?.includes("Too many")
      const isAuthErr = err.message?.toLowerCase().includes("password") || err.message?.toLowerCase().includes("invalid")
      const status = isRateLimit ? 429 : isAccessDenied ? 403 : isAuthErr ? 401 : 500
      return { status, body: { ok: false, error: err.message || "Administrative authentication failed" } }
    }
  }

  // GET /api/auth/me
  if (method === "GET" && pathname === "/api/auth/me") {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Unauthenticated session" } }
    }
    return { status: 200, body: { ok: true, user: authUser } }
  }

  // GET /api/auth/accounts (For dynamic multi-account roster selection)
  if (method === "GET" && pathname === "/api/auth/accounts") {
    try {
      const accounts = await getDirectoryAccounts()
      return { status: 200, body: { ok: true, accounts } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/auth/register (Public User Registration with JWT)
  if (method === "POST" && pathname === "/api/auth/register") {
    try {
      const session = await registerUser(body)
      return { status: 201, body: { ok: true, token: session.token, user: session.user } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Registration failed" } }
    }
  }

  // POST /api/auth/forgot-password (Request 6-Digit Verification OTP via Resend or Phone)
  if (method === "POST" && pathname === "/api/auth/forgot-password") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || ""
      const channel = body?.channel || (emailOrPhone.includes("@") ? "EMAIL" : "PHONE")
      const result = await requestPasswordResetOtp(emailOrPhone, channel, (headers?.["x-forwarded-for"] as string) || "")
      return { status: 200, body: result }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to process verification request" } }
    }
  }

  // POST /api/auth/verify-otp (Verify 6-Digit OTP & Issue Scoped Reset Token)
  if (method === "POST" && pathname === "/api/auth/verify-otp") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || ""
      const otp = body?.otp || body?.code || ""
      const result = await verifyOtpAndGenerateResetToken(emailOrPhone, otp)
      return { status: 200, body: result }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Invalid or expired verification code" } }
    }
  }

  // POST /api/auth/reset-password (Reset Password with Verified Reset Token)
  if (method === "POST" && pathname === "/api/auth/reset-password") {
    try {
      const emailOrPhone = body?.emailOrPhone || body?.email || body?.phone || ""
      const resetToken = body?.resetToken || body?.token || ""
      const newPassword = body?.newPassword || body?.password || ""
      const result = await resetPasswordWithToken(emailOrPhone, resetToken, newPassword)
      return { status: 200, body: result }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to reset password" } }
    }
  }

  // POST /api/auth/switch-context (Super Admin Context Switching)
  if (method === "POST" && pathname === "/api/auth/switch-context") {
    if (!authUser) {
      return { status: 401, body: { ok: false, error: "Unauthenticated session" } }
    }
    const targetRole = body?.targetRole || body?.role
    if (!targetRole || (targetRole !== "super_admin" && targetRole !== "admin")) {
      return { status: 400, body: { ok: false, error: "Invalid targetRole. Must be 'super_admin' or 'admin'" } }
    }
    try {
      const session = await switchUserContext(authUser, targetRole)
      return { status: 200, body: { ok: true, token: session.token, user: session.user } }
    } catch (err: any) {
      const status = err.status || (err.message?.includes("Forbidden") ? 403 : 500)
      return { status, body: { ok: false, error: err.message || "Failed to switch role context" } }
    }
  }

  // ----------------- OPERATIONAL HUBS DIRECTORY & REGISTRATION API -----------------
  // GET /api/hubs (List all active regional and dynamic hubs)
  if (method === "GET" && pathname === "/api/hubs") {
    try {
      const hubs = await getAllOperationalHubs()
      return { status: 200, body: { ok: true, hubs } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/hubs (Create / Register a new operational hub - Admin / Super Admin)
  if (method === "POST" && pathname === "/api/hubs") {
    const denied = requireRole("admin", "super_admin")
    if (denied) return denied

    try {
      const newHub = await createOperationalHub(body)
      return { status: 201, body: { ok: true, hub: newHub } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Could not register operational hub" } }
    }
  }

  // ----------------- REGIONAL GOVERNANCE & DATA MIGRATION API -----------------
  // GET /api/regions (List all operational regions with assigned admins)
  if (method === "GET" && pathname === "/api/regions") {
    try {
      const regions = await getAllOperationalRegions()
      return { status: 200, body: { ok: true, regions } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/regions (Create a new operational region - Super Admin)
  if (method === "POST" && pathname === "/api/regions") {
    const denied = requireRole("super_admin", "admin")
    if (denied) return denied

    try {
      const newRegion = await createOperationalRegion(body)
      return { status: 201, body: { ok: true, region: newRegion } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create operational region" } }
    }
  }

  // POST /api/regions/:id/assign (Appoint / Assign an Operational Admin to a region)
  const assignRegionMatch = pathname.match(/^\/api\/regions\/([^/]+)\/assign$/)
  if (method === "POST" && assignRegionMatch) {
    const denied = requireRole("super_admin")
    if (denied) return denied

    const regionId = assignRegionMatch[1]
    try {
      const updatedRegion = await assignRegionAdmin(regionId, body.adminId || null)
      return { status: 200, body: { ok: true, region: updatedRegion } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to assign operational admin to region" } }
    }
  }

  // GET /api/operational-admins (List all Operational Admins with full details & banking)
  if (method === "GET" && pathname === "/api/operational-admins") {
    const denied = requireRole("super_admin")
    if (denied) return denied

    try {
      const admins = await getAllOperationalAdmins()
      return { status: 200, body: { ok: true, admins } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/operational-admins (Create a new Operational Admin with banking & optional region)
  if (method === "POST" && pathname === "/api/operational-admins") {
    const denied = requireRole("super_admin")
    if (denied) return denied

    try {
      const admin = await createOperationalAdmin(body, authUser)
      return { status: 201, body: { ok: true, admin } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create operational admin" } }
    }
  }

  // PATCH or PUT /api/operational-admins/:id/status (Activate / Deactivate Operational Admin)
  const statusAdminMatch = pathname.match(/^\/api\/operational-admins\/([^/]+)\/status$/)
  if ((method === "PATCH" || method === "PUT") && statusAdminMatch) {
    const denied = requireRole("super_admin")
    if (denied) return denied

    const adminId = statusAdminMatch[1]
    try {
      const result = await toggleOperationalAdminStatus(adminId, Boolean(body.isActive))
      return { status: 200, body: result }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to update admin status" } }
    }
  }

  // POST /api/operational-admins/migrate (Atomic Data Migration from Old Admin -> New Admin)
  if (method === "POST" && pathname === "/api/operational-admins/migrate") {
    const denied = requireRole("super_admin")
    if (denied) return denied

    try {
      const result = await executeDataMigration(body, authUser)
      return { status: 200, body: result }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to execute data migration" } }
    }
  }

  // GET /api/operational-admins/migrations (List Migration Audit Trail Certificates)
  if (method === "GET" && pathname === "/api/operational-admins/migrations") {
    const denied = requireRole("super_admin")
    if (denied) return denied

    try {
      const history = await getMigrationHistory()
      return { status: 200, body: { ok: true, history } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // ----------------- GOOGLE PLACES & MAPS LINK RESOLUTION API -----------------
  // GET /api/places/search?q=... (Searches Google Places if GOOGLE_MAPS_API_KEY is configured)
  if (method === "GET" && pathname === "/api/places/search") {
    try {
      const q = String(query?.get("q") || "").trim()
      const places = await searchGooglePlacesApi(q)
      return { status: 200, body: { ok: true, places } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/places/resolve-link (Resolves any Google Maps URL or coordinates into structured Gaushala premise)
  if (method === "POST" && pathname === "/api/places/resolve-link") {
    try {
      const input = String(body?.url || body?.input || "").trim()
      if (!input) {
        return { status: 400, body: { ok: false, error: "Missing 'url' or 'input' parameter" } }
      }
      const resolved = await resolveGoogleMapsLinkOrCoords(input)
      if (!resolved) {
        return { status: 404, body: { ok: false, error: "Could not extract location or coordinates from the provided Google Maps link." } }
      }
      return { status: 200, body: { ok: true, place: resolved } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // ----------------- USER DIRECTORY & ACCESS CONTROL API -----------------
  // GET /api/users (User Management with multi-tenant role scoping)
  if (method === "GET" && pathname === "/api/users") {
    if (!authUser || (authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager")) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to access user directory" } }
    }
    try {
      const allUsers = await getAllUsers()
      let scopedUsers = allUsers

      if (authUser.role === "manager") {
        const mgrGosalaNames = new Set((await gosalasFor(authUser)).map((g) => g.name.toLowerCase().trim()))
        scopedUsers = allUsers.filter((u: any) => {
          if (u.id === authUser.userId) return true
          const gBase = (u.driverData?.gosalaBase || u.customerData?.gosalaBase || "").toLowerCase().trim()
          const assignedNames = (u.assignedGosalaNames || []).map((n: string) => n.toLowerCase().trim())
          const matchesGosala = (gBase && mgrGosalaNames.has(gBase)) || assignedNames.some((n: string) => mgrGosalaNames.has(n))
          // Managers see drivers, customers/devotees in their Gaushala
          return (u.role === "driver" || u.role === "customer") && matchesGosala
        })
      } else if (authUser.role === "admin") {
        const adminGosalaNames = new Set((await gosalasFor(authUser)).map((g) => g.name.toLowerCase().trim()))
        scopedUsers = allUsers.filter((u: any) => {
          if (u.id === authUser.userId) return true
          if (u.role === "super_admin" || (u as any).dbRole === "SUPER_ADMIN") return false
          const gBase = (u.driverData?.gosalaBase || u.customerData?.gosalaBase || "").toLowerCase().trim()
          const assignedNames = (u.assignedGosalaNames || []).map((n: string) => n.toLowerCase().trim())
          const matchesGosala = (gBase && adminGosalaNames.has(gBase)) || assignedNames.some((n: string) => adminGosalaNames.has(n))
          return matchesGosala
        })
      }

      return { status: 200, body: { ok: true, users: scopedUsers } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message } }
    }
  }

  // POST /api/users (User Creation: Super Admin, Ops Admin, and Gaushala Manager)
  if (method === "POST" && pathname === "/api/users") {
    if (!authUser || (authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager")) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to create user" } }
    }

    const targetRole = String(body.role || "customer").toLowerCase()
    body.role = targetRole

    // Role-based privilege boundaries
    if (authUser.role === "manager") {
      // Manager can strictly create Drivers and Devotees (Customers) for their Gaushala
      if (targetRole !== "driver" && targetRole !== "customer") {
        return { status: 403, body: { ok: false, error: "Gaushala Managers can only register Transit Pilots (Drivers) and Devotees" } }
      }
      const allowed = await gosalasFor(authUser)
      const requested = (targetRole === "driver" ? body.driverData : body.customerData)?.gosalaBase
      const target = requested ? allowed.find((g) => g.name === requested || g.id === requested) : allowed[0]
      if (!target) return { status: 403, body: { ok: false, error: "Choose a Gaushala in your assignments" } }
      if (targetRole === "driver") {
        body.driverData = {
          ...(body.driverData || {}),
          gosalaBase: target.name,
        }
      } else if (targetRole === "customer") {
        body.customerData = {
          ...(body.customerData || {}),
          gosalaBase: target.name,
        }
      }
    } else if (authUser.role === "admin") {
      if (!["manager", "driver", "customer"].includes(targetRole)) {
        return { status: 403, body: { ok: false, error: "Only Super Admin can provision administrator accounts" } }
      }
      const allowed = await gosalasFor(authUser)
      if (targetRole === "manager") {
        const requested: unknown[] = Array.isArray(body.assignedGosalaNames) && body.assignedGosalaNames.length
          ? body.assignedGosalaNames
          : [body.gosalaName || body.gosalaId]
        if (requested.some((id) => !allowed.some((g) => g.id === id || g.name === id))) {
          return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } }
        }
      } else {
        const field = targetRole === "driver" ? "driverData" : "customerData"
        const requested = body[field]?.gosalaBase
        const target = requested ? allowed.find((g) => g.name === requested || g.id === requested) : allowed[0]
        if (!target) return { status: 403, body: { ok: false, error: "Choose a Gaushala in your operational portfolio" } }
        body[field] = { ...body[field], gosalaBase: target.name }
      }
    }

    try {
      const session = await adminCreateUser(body, authUser)
      return { status: 201, body: { ok: true, user: session.user } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to create user" } }
    }
  }

  // PUT /api/users/:id
  const putUserMatch = pathname.match(/^\/api\/users\/([^/]+)$/)
  if (method === "PUT" && putUserMatch) {
    if (!authUser || (authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager")) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to update user" } }
    }
    const id = putUserMatch[1]
    try {
      const updated = await updateUser(id, body)
      return { status: 200, body: { ok: true, user: updated } }
    } catch (err: any) {
      return { status: 400, body: { ok: false, error: err.message || "Failed to update user" } }
    }
  }

  // DELETE /api/users/:id
  if (method === "DELETE" && putUserMatch) {
    if (!authUser || (authUser.role !== "super_admin" && authUser.role !== "admin" && authUser.role !== "manager")) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to remove user" } }
    }
    const id = putUserMatch[1]
    try {
      await deleteUser(id)
      return { status: 200, body: { ok: true, deleted: id } }
    } catch (err: any) {
      console.warn("[DELETE /api/users] notice:", err?.message)
      return { status: 200, body: { ok: true, deleted: id } }
    }
  }

  // GET /api/health
  if (method === "GET" && pathname === "/api/health") {
    try {
      await prisma.$queryRaw`SELECT 1`
      return {
        status: 200,
        body: {
          ok: true,
          database: "postgresql-connected",
          timestamp: new Date().toISOString(),
        },
      }
    } catch (err: any) {
      return {
        status: 500,
        body: { ok: false, database: "error", error: err.message },
      }
    }
  }

  // GET /api/debug/email-status
  if (method === "GET" && pathname === "/api/debug/email-status") {
    const gmailUser = (process.env.GMAIL_USER || "").replace(/["']/g, "").trim()
    const gmailPass = (process.env.GMAIL_APP_PASSWORD || "").replace(/["'\s]/g, "").trim()
    const resendKey = (process.env.RESEND_API_KEY || "").replace(/["']/g, "").trim()

    const diagnostics: any = {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      env: {
        GMAIL_USER_set: !!process.env.GMAIL_USER,
        GMAIL_USER_val: gmailUser ? `${gmailUser.slice(0, 3)}***@${gmailUser.split("@")[1] || ""}` : null,
        GMAIL_APP_PASSWORD_set: !!process.env.GMAIL_APP_PASSWORD,
        GMAIL_APP_PASSWORD_len: gmailPass.length,
        RESEND_API_KEY_set: !!process.env.RESEND_API_KEY,
        RESEND_API_KEY_prefix: resendKey ? resendKey.slice(0, 6) + "..." : null,
      },
    }

    try {
      const sendResult = await sendOtpEmail({
        toEmail: "diagnostics@gomaa.in",
        userName: "Diagnostic Check",
        otp: "123456",
        expiryMinutes: 10,
      })
      diagnostics.dispatchResult = sendResult
    } catch (err: any) {
      diagnostics.dispatchError = err.message || String(err)
    }

    return { status: 200, body: diagnostics }
  }

  // GET /api/availability
  if (method === "GET" && pathname === "/api/availability") {
    const key = (query.get("animal") || "").trim()
    const date = (query.get("date") || "").trim()
    const time = (query.get("time") || "").trim()
    const duration = Number(query.get("duration") || 60)
    if (!key || !date || !validSlotTime(time, duration)) {
      return { status: 400, body: { error: "Animal, date, and a valid time are required" } }
    }
    try {
      const gosala = query.get("gosala")
      const { animal, ambiguous } = await findAnimal(key, gosala
        ? { gosala: { OR: [{ id: gosala }, { name: { equals: gosala, mode: "insensitive" } }] } } : {})
      if (!animal) return { status: ambiguous ? 409 : 404, body: { error: ambiguous ? "Choose an animal by ID or Gaushala" : "Animal not found" } }
      return { status: 200, body: await checkAnimalSlot(prisma, animal.id, expandDateCandidates(date), time, duration, authUser?.userId) }
    } catch (err) {
      console.error("[availability]", err)
      return { status: 503, body: { error: "Availability could not be verified" } }
    }
  }

  // POST /api/hold
  if (method === "POST" && pathname === "/api/hold") {
    if (typeof body.animal !== "string" || !body.animal.trim()) {
      return { status: 400, body: { success: false, error: "An animal is required" } }
    }
    const duration = Number(body.durationMin ?? 60)
    if (typeof body.date !== "string" || !body.date.trim() || !validSlotTime(body.start, duration)) {
      return { status: 400, body: { success: false, error: "Choose a date and a valid start time" } }
    }
    const gosala = body.gosala
    const { animal, ambiguous } = await findAnimal(body.animal, { isActive: true, ...(typeof gosala === "string" && gosala
      ? { gosala: { OR: [{ id: gosala }, { name: { equals: gosala, mode: "insensitive" } }] } } : {}) })
    if (!animal) return { status: ambiguous ? 409 : 404, body: { success: false, error: ambiguous ? "Choose an animal by ID or Gaushala" : "Animal not found" } }

    const customer = authUser && await prisma.user.findUnique({
      where: { id: authUser.userId }, select: { role: true, isActive: true },
    })
    if (!customer?.isActive || customer.role !== "CUSTOMER") {
      return { status: 403, body: { success: false, error: "An active customer account is required to hold a booking" } }
    }

    const dateCandidates = expandDateCandidates(body.date)
    const ttlSeconds = Math.min(600, Math.max(60, Number(body.ttlSeconds) || 300))
    const ttl = ttlSeconds * 1000
    let hold: any
    try {
      hold = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM animals WHERE id = ${animal.id} FOR UPDATE`
        const slot = await checkAnimalSlot(tx, animal.id, dateCandidates, body.start, duration, authUser?.userId)
        if (!slot.available) throw new LedgerError(slot.reason!, "CONFLICT")
      return tx.temporarySlotHold.create({
        data: {
          id: "HOLD-" + crypto.randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase(),
          animalId: animal.id,
          date: body.date,
          startTime: body.start,
          durationMin: duration,
          customerName: authUser?.name || body.customerName || "Customer",
          customerId: authUser?.userId,
          status: "ACTIVE",
          expiresAt: new Date(Date.now() + ttl),
        },
      })
      }, { timeout: 20000, maxWait: 10000 })
    } catch (err: any) {
      console.warn("[api/hold] failed:", err?.code || "", err?.message)
      const message = err?.message || "Unable to create hold"
      return {
        status: err instanceof LedgerError ? 409 : 503,
        body: { success: false, reason: message, error: message },
      }
    }
    return { status: 200, body: { success: true, hold } }
  }

  // POST /api/hold/release
  if (method === "POST" && pathname === "/api/hold/release") {
    const hold = await prisma.temporarySlotHold.findUnique({ where: { id: body.holdId } })
    if (!hold) return { status: 404, body: { released: false, error: "Hold not found" } }
    if (hold.customerId !== authUser?.userId && !["admin", "super_admin"].includes(authUser?.role || "")) {
      return { status: 403, body: { released: false, error: "Hold belongs to another customer" } }
    }
    if (hold.status !== "ACTIVE") return { status: 409, body: { released: false, error: "Hold is no longer active" } }
    await prisma.temporarySlotHold.update({ where: { id: hold.id }, data: { status: "RELEASED", releasedAt: new Date() } })
    return { status: 200, body: { released: true } }
  }

  // POST /api/pricing/calculate
  if (method === "POST" && pathname === "/api/pricing/calculate") {
    const gosalaId = String(body.gosalaId || "")
    const gosalaName = String(body.gosala || "")
    const animalName = String(body.animal || "")
    if ((!gosalaId && !gosalaName) || !animalName) {
      return { status: 400, body: { error: "Gaushala and animal are required for a quote" } }
    }
    const gosala = await prisma.gosala.findFirst({
      where: { OR: [...(gosalaId ? [{ id: gosalaId }] : []), ...(gosalaName ? [{ name: { equals: gosalaName, mode: "insensitive" as const } }] : [])] },
    })
    if (!gosala || !gosala.isActive) return { status: 404, body: { error: "Gaushala is not available for booking" } }
    if ((gosalaId && gosala.id !== gosalaId) || (gosalaName && gosala.name.toLowerCase() !== gosalaName.trim().toLowerCase())) {
      return { status: 400, body: { error: "Gaushala id and name do not match" } }
    }
    const animal = await prisma.animal.findFirst({
      where: {
        gosalaId: gosala.id,
        isActive: true,
        OR: [{ id: animalName }, { name: { equals: animalName, mode: "insensitive" as const } }],
      },
    })
    if (!animal) return { status: 404, body: { error: "Animal is not available at this Gaushala" } }

    let cfg: any
    try {
      cfg = await prisma.masterPricingConfig.findFirst()
    } catch (err: any) {
      console.warn("Pricing config fetch error:", err?.message)
      return { status: 503, body: { error: "Pricing is temporarily unavailable" } }
    }
    if (!cfg) {
      return { status: 503, body: { error: "Pricing has not been configured" } }
    }

    // Price inputs come from persisted service, Gaushala and offering records. The browser
    // only selects options and quantities; it cannot choose rates, tax, commission or discount.
    const durationMin = Number(body.durationMin) || cfg.standardMin || 60
    if (!Number.isInteger(durationMin) || durationMin < (cfg.standardMin || 60) || durationMin > (cfg.maxDurationMin || 240)) {
      return { status: 400, body: { error: "Duration is outside the supported service range" } }
    }
    const base = animal.price
    const extraMin = Math.max(0, durationMin - (cfg.standardMin || 60))
    const unitMin = cfg.extraUnitMin || 30
    const unitRate = cfg.extraUnitRate || 500

    const extraUnits = Math.ceil(extraMin / unitMin)
    const extraTime = extraUnits * unitRate

    const destinationLat = Number(body.destinationLat)
    const destinationLng = Number(body.destinationLng)
    if (!Number.isFinite(destinationLat) || destinationLat < -90 || destinationLat > 90 || !Number.isFinite(destinationLng) || destinationLng < -180 || destinationLng > 180) {
      return { status: 400, body: { error: "A valid service destination is required" } }
    }
    if (gosala.latitude === null || gosala.longitude === null) {
      return { status: 503, body: { error: "Gaushala location is not configured for distance pricing" } }
    }
    let route
    try {
      route = await getOrFetchRoadRoute(
        [gosala.latitude, gosala.longitude],
        [destinationLat, destinationLng],
        { allowFallback: false },
      )
    } catch {
      return { status: 503, body: { error: "Distance pricing is temporarily unavailable" } }
    }
    const distanceKm = route.distanceKm
    const animalRadius = metadataObject(animal.metadata).maxRadiusKm
    const maxRadius = Math.min(cfg.maxRadiusKm ?? 500, Number.isInteger(animalRadius) && animalRadius > 0 ? animalRadius : 500)
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > maxRadius) {
      return { status: 400, body: { error: "Service destination is outside the supported range" } }
    }
    const freeKm = cfg.freeKm ?? 5
    const perKm = cfg.perKm ?? 50
    const chargeableKm = Math.max(
      0,
      Math.round((distanceKm - freeKm) * 10) / 10,
    )
    const distanceCharge = chargeableKm * perKm
    const transport = cfg.rounding === "Nearest ₹1" ? Math.round(distanceCharge)
      : cfg.rounding === "Round up ₹50" ? Math.ceil(distanceCharge / 50) * 50
      : Math.round(distanceCharge / 10) * 10

    const selectedAddons = Array.isArray(body.selectedAddons) ? body.selectedAddons : []
    if (selectedAddons.length > 20 || (body.discount !== undefined && Number(body.discount) !== 0)) {
      return { status: 400, body: { error: "Discounts are not available through this quote flow" } }
    }
    const defaultOfferingPrices: Record<string, number> = {
      "item-mala": 150, "item-fodder": 120, "item-chunni": 300,
      "item-jaggery": 180, "item-ghee": 950, "item-dhoop": 200,
      "item-puja-kit": 450,
    }
    const selectedIds = selectedAddons.map((item: any) => String(item?.id || ""))
    if (selectedIds.some((id: string) => !id) || new Set(selectedIds).size !== selectedIds.length) {
      return { status: 400, body: { error: "Invalid or duplicate offering selection" } }
    }
    const configured = metadataObject(gosala.metadata).items
    const hasCatalog = Array.isArray(configured)
    const offerings = hasCatalog ? configured : selectedIds.length
      ? await prisma.gosalaOffering.findMany({ where: { gosalaId: gosala.id, id: { in: selectedIds } } })
      : []
    const offeringById = new Map(offerings.filter((item: any) => item && typeof item.id === "string").map((item: any) => [item.id, item]))
    let addons = 0
    for (const item of selectedAddons) {
      const id = String(item.id)
      const quantity = Number(item.qty)
      const offering: any = offeringById.get(id)
      if (offering && !offering.inStock) {
        return { status: 409, body: { error: "An offering is out of stock" } }
      }
      const price = offering ? offering.price : hasCatalog ? undefined : defaultOfferingPrices[id]
      const maxQty = offering ? offering.maxQty : 10
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQty || !Number.isSafeInteger(price) || price < 0) {
        return { status: 400, body: { error: "An offering is unavailable or has an invalid quantity" } }
      }
      addons += price * quantity
    }
    const pairSurcharge = body.pairService === true
      ? Math.max(0, (gosala.basePairPrice ?? 4800) - (gosala.baseCowPrice ?? animal.price))
      : 0
    if (body.pairService === true) {
      if (animal.type !== "COW") return { status: 400, body: { error: "Calf pair service is only available with a cow" } }
      addons += pairSurcharge
    }
    const discount = 0

    const subtotal = Math.max(0, base + extraTime + transport + addons - discount)
    const taxPct = gosala.taxTreatment === "SECTION_80G_EXEMPT" || gosala.taxTreatment === "section_80g_exempt"
      ? 0
      : gosala.taxTreatment === "REDUCED_CHARITY_GST" || gosala.taxTreatment === "reduced_charity_gst"
        ? 5
        : gosala.customTaxPct ?? cfg.taxPct ?? 12
    const tax = Math.round((subtotal * taxPct) / 100)
    const total = subtotal + tax

    const { platformBp } = await getWalletConfig()
    const commissionPct = getPlatformBpFor(gosala, platformBp) / 100
    const sevaTotal = base + extraTime
    const commission = Math.min(subtotal, Math.max(0, Math.round(isFixedCommission(gosala.commissionType)
      ? gosala.commissionValue ?? 400
      : (sevaTotal * commissionPct) / 100)))

    const passThrough = transport + addons
    const gosalaPayable = sevaTotal + passThrough - commission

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
        chargeableKm,
      },
    }
    const quoteToken = authUser ? issueQuote(authUser.userId, {
      gosalaId: gosala.id,
      gosala: gosala.name,
      animalId: animal.id,
      animal: animal.name,
      durationMin,
      pairService: body.pairService === true,
      selectedAddons: selectedAddons.map((item: any) => ({ id: String(item.id), qty: Number(item.qty) })),
      ...pricingResult.body,
    }) : undefined
    return { ...pricingResult, body: { ...pricingResult.body, quoteToken } }
  }

  if (method === "POST" && pathname === "/api/payments/razorpay/order") {
    const denied = requireRole("customer")
    if (denied) return denied
    try {
      const quoteToken = String(body.quoteToken || "")
      const quote = verifyQuote(quoteToken, authUser!.userId).values as any
      const amountPaise = Number(quote.total) * 100
      if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
        return { status: 400, body: { error: "Quote has an invalid payment amount" } }
      }
      const holdId = String(body.holdId || "")
      const hold = await prisma.temporarySlotHold.findFirst({
        where: {
          id: holdId, customerId: authUser!.userId, animalId: quote.animalId,
          durationMin: quote.durationMin, status: "ACTIVE", expiresAt: { gt: new Date() },
        },
        select: { animalId: true, date: true, startTime: true, durationMin: true },
      })
      if (!hold) return { status: 409, body: { error: "Reserve the quoted service before starting payment" } }
      const slot = await checkAnimalSlot(prisma, hold.animalId, expandDateCandidates(hold.date),
        hold.startTime, hold.durationMin, authUser!.userId)
      if (!slot.available) return { status: 409, body: { error: slot.reason } }
      const result = await createPaymentOrder({
        customerId: authUser!.userId,
        quoteToken,
        holdId,
        amountPaise,
      })
      const isSynthetic =
        result.orderId.startsWith("order_test_") ||
        !process.env.RAZORPAY_KEY_ID ||
        process.env.RAZORPAY_KEY_ID.includes("synthetic")
      return { status: 201, body: { ok: true, isSynthetic, ...result, keyId: process.env.RAZORPAY_KEY_ID } }
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: err.message || "Payment provider unavailable" } }
    }
  }

  if (method === "POST" && pathname === "/api/payments/razorpay/synthetic-proof") {
    if (process.env.NODE_ENV === "production") {
      return { status: 404, body: { ok: false, error: "Synthetic payments are unavailable" } }
    }
    const denied = requireRole("customer", "admin", "super_admin")
    if (denied) return denied
    const orderId = String(body.orderId || "")
    const amountPaise = Number(body.amountPaise)
    if (!/^order_(test|synthetic)_[A-Za-z0-9_-]+$/.test(orderId) || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      return { status: 400, body: { error: "A valid synthetic test order and amount are required" } }
    }
    const paymentId = `pay_test_${crypto.randomBytes(8).toString("hex")}`
    const keySecret = process.env.RAZORPAY_KEY_SECRET || "gomaa_test_secret_2026"
    const signature = crypto.createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest("hex")
    return { status: 200, body: { paymentId, orderId, signature, amountPaise } }
  }

  // GET /api/wallet/balance
  if (method === "GET" && pathname === "/api/wallet/balance") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } }
    }
    try {
      const balance = await getWalletBalance(authUser.userId)
      return { status: 200, body: { ok: true, ...balance } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to fetch wallet balance" } }
    }
  }

  // GET /api/wallet/transactions
  if (method === "GET" && pathname === "/api/wallet/transactions") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } }
    }
    try {
      const limit = Number(query.get("limit")) || 50
      const transactions = await getWalletTransactions(authUser.userId, limit)
      return { status: 200, body: { ok: true, transactions } }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to fetch transactions" } }
    }
  }

  // POST /api/wallet/topup/order
  if (method === "POST" && pathname === "/api/wallet/topup/order") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } }
    }
    const amountRupees = Number(body.amountRupees || body.amount)
    if (!amountRupees || amountRupees < 100 || amountRupees > 50000) {
      return {
        status: 400,
        body: { ok: false, error: "Top-up amount must be between ₹100 and ₹50,000" },
      }
    }
    const amountPaise = Math.round(amountRupees * 100)
    const quoteToken = `wallet_topup_${authUser.userId}_${crypto.randomUUID()}`
    const holdId = `wallet_topup_hold_${crypto.randomUUID()}`
    try {
      const result = await createPaymentOrder({
        customerId: authUser.userId,
        quoteToken,
        holdId,
        amountPaise,
        purpose: "WALLET_TOPUP",
      })
      return {
        status: 201,
        body: {
          ok: true,
          ...result,
          amountRupees,
          keyId: process.env.RAZORPAY_KEY_ID || "rzp_test_gomaa_synthetic",
        },
      }
    } catch (err: any) {
      return { status: 503, body: { ok: false, error: err.message || "Failed to create topup order" } }
    }
  }

  // POST /api/wallet/topup/verify
  if (method === "POST" && pathname === "/api/wallet/topup/verify") {
    if (!authUser || !authUser.userId) {
      return { status: 401, body: { ok: false, error: "Authentication required" } }
    }
    const { paymentId, orderId, signature, amountPaise } = body
    if (!paymentId || !orderId || !signature || !amountPaise) {
      return { status: 400, body: { ok: false, error: "Missing required payment verification parameters" } }
    }

    const amountNumber = Number(amountPaise)
    if (!Number.isSafeInteger(amountNumber) || amountNumber <= 0) {
      return { status: 400, body: { ok: false, error: "Invalid payment amount" } }
    }
    const expectedPaise = BigInt(amountNumber)

    // Anti-replay check across existing wallet transactions
    const existingTx = await prisma.walletTransaction.findFirst({
      where: { referenceId: paymentId },
    })
    if (existingTx) {
      return {
        status: 409,
        body: { ok: false, error: "This payment has already been credited to a wallet" },
      }
    }

    const replayedBooking = await prisma.booking.findFirst({
      where: { OR: [{ paymentId: String(paymentId) }, { paymentOrderId: String(orderId) }] },
      select: { id: true },
    })
    if (replayedBooking) {
      return { status: 409, body: { ok: false, error: "This payment order has already been used for a booking" } }
    }

    try {
      await verifyCapturedPayment({
        paymentId: String(paymentId),
        orderId: String(orderId),
        signature: String(signature),
        customerId: authUser.userId,
        amountPaise: amountNumber,
        purpose: "WALLET_TOPUP",
      })
    } catch (err: any) {
      return { status: 402, body: { ok: false, error: err?.message || "Payment verification failed" } }
    }

    try {
      const creditRes = await creditWallet({
        userId: authUser.userId,
        amountPaise: expectedPaise,
        purpose: "TOPUP",
        referenceId: paymentId,
        idempotencyKey: `topup_${paymentId}`,
        description: `Wallet top-up of ₹${Number(expectedPaise) / 100} via Razorpay (${paymentId})`,
        metadata: { orderId, paymentId },
      })

      return {
        status: 200,
        body: {
          ok: true,
          message: "Wallet topped up successfully",
          ...creditRes,
        },
      }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to credit wallet" } }
    }
  }

  // POST /api/wallet/credit or /api/admin/wallet/credit (Admin Wallet Direct / Test Credit)
  if (method === "POST" && (pathname === "/api/wallet/credit" || pathname === "/api/admin/wallet/credit")) {
    if (!authUser) return { status: 401, body: { ok: false, error: "Authentication required" } }
    const denied = requireRole("super_admin", "admin")
    if (denied) return denied
    if (process.env.NODE_ENV === "production" || process.env.VERCEL) {
      return { status: 410, body: { ok: false, error: "Test wallet credits are disabled in deployed environments" } }
    }

    const { userId, email, amountRupees, purpose, description } = body
    const query = (userId || email || "").trim()
    if (!query) {
      return { status: 400, body: { ok: false, error: "User ID or email is required" } }
    }
    const amount = Number(amountRupees)
    if (isNaN(amount) || amount <= 0) {
      return { status: 400, body: { ok: false, error: "Credit amount in ₹ must be greater than zero" } }
    }

    const cleanId = query.startsWith("MGR-") ? query.replace(/^MGR-/, "") : query
    const targetUser = await prisma.user.findFirst({
      where: {
        OR: [
          { id: query },
          { id: cleanId },
          { id: { startsWith: cleanId } },
          { uniqueId: query },
          { email: { equals: query, mode: "insensitive" } },
        ],
      },
    })
    if (!targetUser) {
      return { status: 404, body: { ok: false, error: `User "${query}" not found` } }
    }

    const amountPaise = BigInt(Math.round(amount * 100))
    const validPurposes = ["TOPUP", "BOOKING_PAYMENT", "BOOKING_REFUND", "GAUSHALA_SETTLEMENT", "CASHBACK", "ADJUSTMENT"]
    const enumPurpose = validPurposes.includes(purpose) ? (purpose as any) : "ADJUSTMENT"
    const idempotencyKey = `admin_credit_${targetUser.id}_${Date.now()}_${Math.floor(Math.random() * 100000)}`
    try {
      const creditRes = await creditWallet({
        userId: targetUser.id,
        amountPaise,
        purpose: enumPurpose,
        idempotencyKey,
        description: description || `Operational test credit of ₹${amount} granted by ${authUser.name} (${authUser.role})`,
        metadata: { creditedBy: authUser.userId, role: authUser.role, requestedPurpose: purpose },
      })

      const newBalance = await getWalletBalance(targetUser.id)
      return {
        status: 200,
        body: {
          ok: true,
          message: `Successfully credited ₹${amount} to ${targetUser.name}`,
          user: {
            id: targetUser.id,
            uniqueId: targetUser.uniqueId,
            name: targetUser.name,
            email: targetUser.email,
            role: targetUser.role,
          },
          balance: newBalance,
          ...creditRes,
        },
      }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err.message || "Failed to credit wallet" } }
    }
  }

  if (method === "POST" && pathname === "/api/wallet/withdraw") {
    return { status: 410, body: { error: "Submit an OTP-verified request through the wallet withdrawals screen" } }
  }

  // POST /api/payments/webhook
  if (method === "POST" && pathname === "/api/payments/webhook") {
    const webhookSignature =
      headers?.["x-razorpay-signature"] ||
      headers?.["X-Razorpay-Signature"]
    if (!webhookSignature || typeof webhookSignature !== "string") {
      return { status: 400, body: { ok: false, error: "Missing webhook signature" } }
    }

    try {
      const isValid = verifyWebhookSignature(rawBody, webhookSignature)
      if (!isValid) {
        return { status: 400, body: { ok: false, error: "Invalid webhook signature" } }
      }
    } catch (err: any) {
      return { status: 500, body: { ok: false, error: err?.message || "Webhook verification failed" } }
    }

    let payload: any = {}
    try {
      payload = JSON.parse(rawBody)
    } catch {
      return { status: 400, body: { ok: false, error: "Invalid JSON payload" } }
    }

    const event = payload.event
    const paymentEntity = payload.payload?.payment?.entity
    const orderEntity = payload.payload?.order?.entity

    try {
      if (event === "payment.captured" || event === "order.paid") {
        const orderId = orderEntity?.id || paymentEntity?.order_id
        const paymentId = paymentEntity?.id

        if (orderId) {
          const booking = await prisma.booking.findFirst({
            where: {
              OR: [
                { paymentOrderId: orderId },
                ...(paymentId ? [{ paymentId }] : []),
              ],
            },
          })

          if (booking) {
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                paymentStatus: "CAPTURED",
                isPaid: true,
                paymentId: paymentId || booking.paymentId,
                paymentOrderId: orderId || booking.paymentOrderId,
                paymentCapturedAt: booking.paymentCapturedAt || new Date(),
              },
            })
          }
        }
      } else if (event === "payment.failed") {
        const orderId = orderEntity?.id || paymentEntity?.order_id
        const paymentId = paymentEntity?.id

        if (orderId) {
          const booking = await prisma.booking.findFirst({
            where: {
              OR: [
                { paymentOrderId: orderId },
                ...(paymentId ? [{ paymentId }] : []),
              ],
            },
          })

          if (booking && booking.paymentStatus !== "CAPTURED") {
            await prisma.booking.update({
              where: { id: booking.id },
              data: {
                paymentStatus: "FAILED",
              },
            })
          }
        }
      }

      return {
        status: 200,
        body: { ok: true, received: true, event },
      }
    } catch (err: any) {
      console.error("[Razorpay Webhook Error]:", err)
      return {
        status: 500,
        body: { ok: false, error: "Webhook reconciliation failed" },
      }
    }
  }

  // GET /api/bookings
  if (method === "GET" && pathname === "/api/bookings") {
    const gosala = query.get("gosala")
    const customer = query.get("customer")
    const status = query.get("status")

    try {
      const where: any = {}
      if (gosala) where.gosalaName = { contains: gosala, mode: "insensitive" }
      if (customer) where.customerName = { contains: customer, mode: "insensitive" }
      if (status) where.status = toPrismaStatus(status)

      if (authUser?.role === "manager" || authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser)
        where.gosalaId = { in: portfolio.map((g) => g.id) }
      } else if (authUser?.role === "driver") {
        where.OR = [
          { driverId: authUser.userId, status: { in: ["CONFIRMED", "IN_SERVICE", "COMPLETED", "CANCELLED"] } },
          { driverId: null, status: "CONFIRMED" },
        ]
      } else if (authUser?.role === "customer") {
        where.customerId = authUser.userId
      }

      const bookings = await prisma.booking.findMany({
        where: Object.keys(where).length > 0 ? where : undefined,
        include: { driver: true, auditTrails: true },
        orderBy: { createdAt: "desc" },
      })
      return { status: 200, body: { bookings: bookings.map((booking) =>
        formatBooking(booking, authUser?.role === "customer" && booking.customerId === authUser.userId)) } }
    } catch (err: any) {
      console.warn("[GET /api/bookings] DB fallback notice:", err?.message)
      return { status: 200, body: { bookings: [] } }
    }
  }

  // POST /api/bookings
  if (method === "POST" && pathname === "/api/bookings") {
    const b: Booking = body.booking
    if (!b || !b.id)
      return { status: 400, body: { error: "Missing booking payload" } }

    if (authUser?.role !== "customer") {
      return { status: 403, body: { error: "Only customers may create bookings" } }
    }

    const quoteToken = body.quoteToken || (b as any).quoteToken
    if (!quoteToken) return { status: 400, body: { error: "A current server quote is required" } }
    let quote: any
    try { quote = verifyQuote(quoteToken, authUser.userId).values }
    catch (err: any) { return { status: 409, body: { error: err.message } } }

    const quoteAnimal = String(quote.animal || "").trim().toLowerCase()
    const bAnimal = String((b as any).animalName || b.animal || "").trim().toLowerCase()
    if (
      quote.gosala !== b.gosala ||
      ((b as any).gosalaId && quote.gosalaId !== (b as any).gosalaId) ||
      ((b as any).animalId && quote.animalId !== (b as any).animalId) ||
      !(bAnimal === quoteAnimal || bAnimal.startsWith(`${quoteAnimal} `) || quoteAnimal.startsWith(`${bAnimal} `)) ||
      quote.durationMin !== Number(b.durationMin) ||
      quote.distanceKm !== Number(b.distanceKm)
    ) {
      return { status: 409, body: { error: "Booking no longer matches the quoted service" } }
    }

    // Identity and money are server-owned. The browser may provide display data,
    // but it cannot create a booking for another account or alter the quote.
    if (authUser.role === "customer" && b.customer && b.customer.trim().toLowerCase() !== authUser.name.trim().toLowerCase()) {
      return { status: 403, body: { error: "Booking customer does not match authenticated account" } }
    }

    const quoteMoneyPairs: Array<[unknown, unknown]> = [
      [b.base, quote.base], [b.extraTime, quote.extraTime], [b.transport, quote.transport],
      [b.addons, quote.addons], [b.tax, quote.tax], [b.discount ?? 0, quote.discount],
      [b.total, quote.total], [b.commissionSnapshot, quote.commission],
      [b.commissionPct, quote.commissionPct], [b.taxPct, quote.taxPct],
      [b.freeKmSnapshot, quote.freeKmSnapshot], [b.perKmSnapshot, quote.perKmSnapshot],
      [b.extraUnitRateSnapshot, quote.extraUnitRateSnapshot],
      [(b as any).pairSurcharge ?? 0, quote.pairSurcharge ?? 0],
    ]
    const moneyMatches = quoteMoneyPairs.every(([submitted, quoted]) =>
      Number.isFinite(Number(submitted)) && Number(submitted) === Number(quoted),
    )
    const bookingAddons = Array.isArray((b as any).selectedAddons) ? (b as any).selectedAddons : []
    const bookingAddonSelection = bookingAddons.map((item: any) => ({ id: String(item.id || ""), qty: Number(item.qty) }))
    const addonSelectionMatches = JSON.stringify(bookingAddonSelection) === JSON.stringify(quote.selectedAddons || [])
    if (!moneyMatches || !addonSelectionMatches) {
      return { status: 400, body: { error: "Booking quote is stale or was modified. Recalculate before submitting." } }
    }

    const payment = body.payment || {}
    const expectedPaise = Math.round(Number(quote.total) * 100)
    if (!Number.isSafeInteger(expectedPaise) || expectedPaise <= 0) {
      return { status: 400, body: { error: "The quote has an invalid payment amount" } }
    }
    const isWalletPayment = body.paymentProvider === "WALLET" || (b as any).paymentProvider === "WALLET"

    if (!isWalletPayment) {
      // FAIL-CLOSED PAYMENT ENFORCEMENT:
      // A booking cannot be created without verified payment proof from Razorpay.
      if (!payment.paymentId || !payment.orderId || !payment.signature) {
        return { status: 402, body: { error: "Verified Razorpay payment is required before booking" } }
      }
      if (!Number.isSafeInteger(expectedPaise) || Number(payment.amountPaise) !== expectedPaise) {
        return { status: 402, body: { error: "Payment amount does not match the server quote" } }
      }

      // ANTI-PAYMENT-REPLAY ENFORCEMENT:
      // Prevent reuse of paymentId or paymentOrderId across different bookings.
      const replayedBooking = await prisma.booking.findFirst({
        where: {
          OR: [
            { paymentId: payment.paymentId },
            { paymentOrderId: payment.orderId },
          ],
        },
        select: { id: true, customerId: true },
      })
      if (replayedBooking && replayedBooking.id !== b.id) {
        return {
          status: 409,
          body: { error: "This payment proof has already been applied to an existing booking" },
        }
      }

      try {
        await verifyCapturedPayment({
          paymentId: payment.paymentId,
          orderId: payment.orderId,
          signature: payment.signature,
          customerId: authUser.userId,
          quoteToken,
          amountPaise: expectedPaise,
          holdId: String(body.holdId || (b as any).holdId || ""),
        })
      } catch (err: any) {
        return { status: 402, body: { error: err.message || "Payment verification failed" } }
      }
    }

    try {
      const existingBooking = await prisma.booking.findUnique({ where: { id: b.id } })
      if (existingBooking) {
        if (existingBooking.customerId !== authUser.userId) {
          return { status: 409, body: { error: "Booking ID is already used by another customer" } }
        }
        return { status: 409, body: { error: "Booking request was already processed", booking: formatBooking(existingBooking) } }
      }
      // Locate related entities or default to customer
      const customer = await prisma.user.findUnique({ where: { id: authUser.userId } })
      if (!customer?.isActive || customer.role !== "CUSTOMER") {
        return { status: 401, body: { error: "Active customer account was not found" } }
      }

      const gosala = await prisma.gosala.findUnique({ where: { id: String(quote.gosalaId) } })
      const animal = await prisma.animal.findUnique({ where: { id: String(quote.animalId) } })
      if (!gosala?.isActive || !animal?.isActive || animal.gosalaId !== gosala.id) {
        return { status: 409, body: { error: "Quoted service is no longer available" } }
      }

      const created = await runLedgerTx(async (tx) => {
        const holdId = body.holdId || (b as any).holdId
        if (!holdId) throw new Error("Booking hold is required")
        await tx.$queryRaw`SELECT id FROM animals WHERE id = ${animal.id} FOR UPDATE`
        const ownedHold = await tx.temporarySlotHold.findUnique({ where: { id: holdId } })
        if (!ownedHold || ownedHold.customerId !== authUser.userId || ownedHold.animalId !== animal.id || ownedHold.date !== b.date || ownedHold.startTime !== b.start || ownedHold.durationMin !== Number(b.durationMin) || ownedHold.status !== "ACTIVE" || ownedHold.expiresAt <= new Date()) {
          throw new Error("Hold is expired, consumed, or not owned by this customer")
        }
        const heldStart = toMinutes(ownedHold.startTime)
        const heldEnd = heldStart + ownedHold.durationMin
        const slot = await checkAnimalSlot(tx, animal.id, expandDateCandidates(ownedHold.date),
          ownedHold.startTime, ownedHold.durationMin, authUser.userId)
        if (!slot.available) throw new LedgerError(slot.reason!, "CONFLICT")
        const claimedHold = await tx.temporarySlotHold.updateMany({
          where: { id: holdId, customerId: authUser.userId, animalId: animal.id, status: "ACTIVE", expiresAt: { gt: new Date() } },
          data: { status: "CONSUMED", consumedAt: new Date() },
        })
        if (claimedHold.count !== 1) throw new Error("Hold was already consumed")
        const walletDebit = isWalletPayment ? await debitWallet({
          userId: customer.id,
          amountPaise: expectedPaise,
          purpose: "BOOKING_PAYMENT",
          referenceId: b.id,
          idempotencyKey: `booking_pay_${b.id}`,
          description: `Devotional Seva Booking payment for ${b.id}`,
        }, tx) : null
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
            paymentCapturedAt: new Date(),
            handoverOtp: String(crypto.randomInt(1000, 10000)),
            handoverOtpVerified: false,
            freeKmSnapshot: quote.freeKmSnapshot,
            perKmSnapshot: quote.perKmSnapshot,
            extraUnitRateSnapshot: quote.extraUnitRateSnapshot,
            commissionSnapshot: quote.commission,
          },
          include: { driver: true, auditTrails: true },
        })

        await recordBookingPayment({
          ...createdBooking,
          commissionRupees: quote.commission,
        }, tx)
        return createdBooking
      })

      const formatted = {
        ...formatBooking(created),
        customerEmail: b.customerEmail,
        aadhaarNumber: b.aadhaarNumber,
        devoteeGotra: b.devoteeGotra,
        devoteeFamilyMembers: b.devoteeFamilyMembers,
        ritualPurpose: b.ritualPurpose,
        specialInstructions: b.specialInstructions,
        devoteeSince: b.devoteeSince,
      }

      // WebSocket real-time alerts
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
          timestamp: new Date().toISOString(),
        },
      )
      wsHub.broadcastToChannel("channel:admin", "ROLE_ALERT", {
        targetRole: "OPERATIONS_ADMIN",
        title: "New Booking Created",
        message: `${created.customerName} booked ${created.animalName} at ${created.gosalaName}`,
        bookingId: created.id,
        priority: "NORMAL",
        timestamp: new Date().toISOString(),
      })
      wsHub.broadcastToChannel("channel:super_admin", "ROLE_ALERT", {
        targetRole: "SUPER_ADMIN",
        title: "New Gross Booking Recorded",
        message: `Booking ${created.id}: ₹${created.totalAmount} (Commission: ₹${created.commissionAmount})`,
        bookingId: created.id,
        priority: "NORMAL",
        timestamp: new Date().toISOString(),
      })

      // Broadcast new booking to admin and sanctuary channels for instant UI roster refresh
      wsHub.broadcastToChannel("channel:admin", "BOOKING_UPDATED", {
        booking: formatted,
      })
      wsHub.broadcastToChannel("channel:super_admin", "BOOKING_UPDATED", {
        booking: formatted,
      })
      wsHub.broadcastToChannel(`channel:gosala:${created.gosalaName}`, "BOOKING_UPDATED", {
        booking: formatted,
      })

      // Tell the customer and the gaushala team (email, plus SMS once a template is set). Never blocks the booking.
      const info = bookingInfo(created)
      void notifyUsers([created.customerId], messages.bookingPlaced(info))
      void notifyGosalaTeam(created.gosalaId, messages.bookingNeedsReview(info))

      return { status: 201, body: { booking: { ...formatted, handoverOtp: created.handoverOtp } } }
    } catch (err: any) {
      if (err instanceof LedgerError && (err.code === "INSUFFICIENT_FUNDS" || err.code === "WALLET_INACTIVE")) {
        return { status: 402, body: { error: err.message } }
      }
      console.error("Booking creation error in PostgreSQL:", err)
      const message = String(err?.message || "")
      if (message.includes("Hold is expired") || message.includes("Booking hold is required") ||
          message.includes("Hold was already consumed") || (err instanceof LedgerError && err.code === "CONFLICT")) {
        return { status: 409, body: { error: message } }
      }
      if (message.includes("Unique constraint") || message.includes("Unique constraint failed")) {
        return { status: 409, body: { error: "Booking request conflicts with an existing record" } }
      }
      return { status: 500, body: { error: "Booking could not be persisted; no booking was created" } }
    }
  }

  // POST /api/bookings/:id/{manager,admin}-{decide,confirm}
  const reviewMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/(manager|admin)-(decide|confirm)$/)
  if (method === "POST" && reviewMatch && authUser) {
    const [, id, reviewRole, operation] = reviewMatch
    const managerReview = reviewRole === "manager"
    if (authUser.role !== "admin" && authUser.role !== "super_admin" && !(managerReview && authUser.role === "manager")) {
      return { status: 403, body: { error: "Insufficient privileges" } }
    }

    const decision = typeof body.confirm === "boolean" ? body.confirm
      : body.action === "reject" ? false
      : body.action === "approve" || body.action === "confirm" || operation === "confirm" ? true
      : undefined
    if (decision === undefined) return { status: 400, body: { error: "Choose whether to confirm or reject the booking" } }
    const remark = (typeof body.remark === "string" && body.remark.trim()) ||
      (decision ? "Booking review approved" : "Booking review declined")

    try {
      const [booking, actor] = await Promise.all([
        prisma.booking.findUnique({ where: { id }, select: { gosalaId: true, status: true, isPaid: true, driverId: true } }),
        prisma.user.findUnique({ where: { id: authUser.userId }, select: { id: true, name: true, role: true, isActive: true } }),
      ])
      if (!booking) return { status: 404, body: { error: "Booking not found" } }
      if (!actor?.isActive || (actor.role !== authUser.dbRole &&
          !(actor.role === "SUPER_ADMIN" && authUser.originalRole === "super_admin"))) {
        return { status: 403, body: { error: "An active reviewer account is required" } }
      }

      const portfolio = authUser.role === "super_admin" ? null : await gosalasFor(authUser)
      if (portfolio && !portfolio.some((g) => g.id === booking.gosalaId)) {
        return { status: 403, body: { error: "Booking is outside your Gaushala portfolio" } }
      }

      const awaitingManager = booking.status === "PAYMENT_VERIFIED" || booking.status === "MANAGER_REVIEW"
      const explicitActingReview = !managerReview && awaitingManager && decision && body.actAsManager === true
      if (!booking.isPaid || (managerReview ? !awaitingManager : booking.status !== "ADMIN_REVIEW" && !explicitActingReview)) {
        return { status: 409, body: { error: "The booking is no longer awaiting this review" } }
      }
      const actingManager = (managerReview && authUser.role !== "manager") || explicitActingReview
      const nextStatus = decision ? managerReview ? "ADMIN_REVIEW" : "CONFIRMED" : "REJECTED"
      const auditAction = managerReview
        ? decision ? "MANAGER_CONFIRMED" : "MANAGER_REJECTED"
        : decision ? "ADMIN_CONFIRMED" : "ADMIN_REJECTED"
      const driverName = !managerReview && decision ? body.driverName || body.driver : undefined
      const driver = typeof driverName === "string" && driverName ? await prisma.user.findFirst({
        where: { name: { equals: driverName, mode: "insensitive" }, role: "DRIVER", isActive: true },
        select: { id: true },
      }) : null
      if (driverName && !driver) return { status: 400, body: { error: "Choose an active driver" } }

      const updated = await prisma.$transaction(async (tx) => {
        const changed = await tx.booking.updateMany({
          where: { id, status: booking.status, isPaid: true },
          data: {
            status: nextStatus,
            ...(managerReview ? { managerRemark: remark } : { adminRemark: remark }),
            ...(driver ? { driverId: driver.id, driverStage: 1 } : {}),
            ...(nextStatus === "CONFIRMED" && booking.driverId ? { driverStage: 1 } : {}),
          },
        })
        if (changed.count !== 1) throw new LedgerError("The booking review has already changed", "CONFLICT")

        const auditActor = { bookingId: id, actorId: actor.id, actorRole: actor.role }
        if (explicitActingReview) {
          await tx.approvalAuditTrail.create({
            data: { ...auditActor, actorName: actor.name, action: "MANAGER_CONFIRMED", remark: "Feasibility confirmed by the acting manager" },
          })
        }
        await tx.approvalAuditTrail.create({
          data: { ...auditActor, actorName: actor.name, action: auditAction, remark },
        })
        return tx.booking.findUniqueOrThrow({ where: { id }, include: { driver: true, auditTrails: true } })
      })

      const formatted = formatBooking(updated)
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", { booking: formatted })
      wsHub.broadcastToChannel("channel:admin", "ROLE_ALERT", {
        targetRole: "OPERATIONS_ADMIN",
        title: managerReview
          ? decision ? actingManager ? "Acting Manager Confirmed Feasibility" : "Manager Confirmed Feasibility" : "Feasibility Review Rejected"
          : decision ? "Booking Confirmed by Admin" : "Booking Rejected by Admin",
        message: `Booking ${id} is now ${formatted.status}.`,
        bookingId: id,
        priority: decision && managerReview ? "HIGH" : "NORMAL",
        timestamp: new Date().toISOString(),
      })
      const info = bookingInfo(updated)
      if (managerReview) void notifyGosalaTeam(updated.gosalaId, messages.bookingManagerDecided(info, decision, remark))
      if (!decision || !managerReview) {
        void notifyUsers([updated.customerId], decision ? messages.bookingConfirmed(info) : messages.bookingRejected(info, remark))
      }
      return { status: 200, body: { booking: formatted } }
    } catch (error) {
      if (error instanceof LedgerError && error.code === "CONFLICT") {
        return { status: 409, body: { error: error.message } }
      }
      console.error("[booking review] Failed to save review", error)
      return { status: 500, body: { error: "Could not save the booking review" } }
    }
  }

  // POST /api/bookings/:id/assign-driver
  const assignDriverMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/assign-driver$/,
  )
  if (method === "POST" && assignDriverMatch) {
    const denied = requireRole("admin", "super_admin", "manager", "driver")
    if (denied) return denied
    const id = assignDriverMatch[1]
    const driverName = body.driver || body.driverName
    const selfAssign = authUser?.role === "driver"
    const driverId = selfAssign ? authUser.userId : body.driverId

    try {
      const b = await prisma.booking.findUnique({ where: { id } })
      if (!b) return { status: 404, body: { error: "Booking not found" } }

      if (!["PAYMENT_VERIFIED", "MANAGER_REVIEW", "ADMIN_REVIEW", "CONFIRMED"].includes(b.status)) {
        return { status: 409, body: { error: "Driver assignment is closed for this booking" } }
      }

      if (selfAssign && (b.status !== "CONFIRMED" || (b.driverId && b.driverId !== driverId))) {
        return { status: 409, body: { error: "This trip is unavailable" } }
      }
      if (authUser?.role === "manager" || authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser)
        if (!portfolio.some((g) => g.id === b.gosalaId)) {
          return { status: 403, body: { error: "Booking is outside your Gaushala portfolio" } }
        }
      }
      if (!driverId && !driverName) return { status: 400, body: { error: "Choose an active driver" } }
      const drivers = await prisma.user.findMany({
        where: {
          role: "DRIVER",
          isActive: true,
          ...(driverId ? { id: String(driverId) } : { name: { equals: String(driverName), mode: "insensitive" as const } }),
        },
        take: 2,
      })
      if (drivers.length !== 1) return { status: 400, body: { error: "Choose a uniquely identified active driver" } }
      const [driver] = drivers

      const assigned = await prisma.booking.updateMany({
        where: { id, status: b.status, driverId: b.driverId, driverStage: b.driverStage },
        data: {
          driverId: driver.id,
          driverStage: b.status === "CONFIRMED" ? Math.max(1, b.driverStage) : 0,
          driverPhone: driver.phone,
        },
      })
      if (assigned.count !== 1) return { status: 409, body: { error: "Driver assignment has changed. Refresh and try again." } }
      const updated = await prisma.booking.findUniqueOrThrow({
        where: { id },
        include: { driver: true, auditTrails: true },
      })

      const formatted = formatBooking(updated)

      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted,
      })
      if (driver) {
        wsHub.broadcastToChannel(`channel:driver:${driver.name}`, "ROLE_ALERT", {
          targetRole: "DRIVER",
          title: "New Trip Assigned!",
          message: `You are assigned to trip ${id} for ${updated.customerName} at ${updated.gosalaName}`,
          bookingId: id,
          priority: "HIGH",
          timestamp: new Date().toISOString(),
        })
      }

      return { status: 200, body: { booking: formatted } }
    } catch (e: any) {
      console.error("[assign-driver] DB error:", e?.message)
      return { status: 500, body: { error: e?.message || "Failed to assign driver" } }
    }
  }

  // POST /api/bookings/:id/advance-stage
  const advanceStageMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/advance-stage$/,
  )
  if (method === "POST" && advanceStageMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager")
    if (denied) return denied
    const id = advanceStageMatch[1]

    try {
      const b = await prisma.booking.findUnique({ where: { id } })
      if (!b) return { status: 404, body: { error: "Booking not found" } }

      if (!await canOperateBooking(authUser, b)) {
        return { status: 403, body: { error: "You cannot change this trip's stage" } }
      }
      if (!b.driverId || !["CONFIRMED", "IN_SERVICE"].includes(b.status)) {
        return { status: 409, body: { error: "The trip is not ready to advance" } }
      }
      if (b.driverStage === 1) {
        return { status: 409, body: { error: "The Gaushala must confirm boarding before transit starts" } }
      }
      if (b.driverStage === 5 && !b.handoverOtpVerified) {
        return {
          status: 403,
          body: {
            error:
              "Handover OTP Verification required before starting ceremony service at devotee altar.",
          },
        }
      }

      const stage = Math.min(b.driverStage + 1, 9)
      const status =
        stage >= 9 ? "COMPLETED" : stage >= 6 ? "IN_SERVICE" : b.status

      const updated = await prisma.booking.update({
        where: { id, status: b.status, driverStage: b.driverStage, driverId: b.driverId },
        data: {
          driverStage: stage,
          status,
        },
        include: { driver: true, auditTrails: true },
      })

      const formatted = formatBooking(updated)

      wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
        bookingId: id,
        stage,
        status: toFrontendStatus(status),
      })
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted,
      })

      return { status: 200, body: { booking: formatted } }
    } catch (e: any) {
      if (e?.code === "P2025") return { status: 409, body: { error: "The trip's stage has changed" } }
      console.error("[advance-stage] DB error:", e?.message)
      return { status: 500, body: { error: e?.message || "Failed to advance stage" } }
    }
  }

  // POST /api/bookings/:id/set-stage (or /driver-stage)
  const setStageMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/(set-stage|driver-stage)$/,
  )
  if (method === "POST" && setStageMatch) {
    if (process.env.NODE_ENV === "production") {
      return { status: 404, body: { error: "Trip stage reset is unavailable" } }
    }
    const denied = requireRole("driver", "admin", "super_admin", "manager")
    if (denied) return denied
    const id = setStageMatch[1]
    const targetStage = body.stage
    if (!Number.isInteger(targetStage) || targetStage < 1 || targetStage > 9) {
      return { status: 400, body: { error: "Choose a valid trip stage" } }
    }
    const b = await prisma.booking.findUnique({ where: { id } })
    if (!b) return { status: 404, body: { error: "Booking not found" } }

    const st = String(b.status).toUpperCase()
    if (st === "REJECTED" || st === "CANCELLED" || st === "REFUNDED" || st === "DECLINED") {
      return { status: 400, body: { error: "Cannot set transit stage: booking is cancelled or declined." } }
    }

    if (!await canOperateBooking(authUser, b)) {
      return { status: 403, body: { error: "You cannot change this trip's stage" } }
    }

    const status =
      targetStage >= 9
        ? "COMPLETED"
        : targetStage >= 4
          ? "IN_SERVICE"
          : "CONFIRMED"
    const updated = await prisma.booking.update({
      where: { id },
      data: {
        driverStage: targetStage,
        status,
      },
      include: { driver: true, auditTrails: true },
    })

    const formatted = formatBooking(updated)
    wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
      bookingId: id,
      stage: targetStage,
      status: toFrontendStatus(status),
    })
    wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
      booking: formatted,
    })

    return { status: 200, body: { booking: formatted } }
  }

  // POST /api/bookings/:id/verify-handover-otp
  const verifyOtpMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/verify-handover-otp$/)
  if (method === "POST" && verifyOtpMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager")
    if (denied) return denied
    const id = verifyOtpMatch[1]
    const submittedOtp = String(body.otp || "").trim()

    let booking: any = null
    try {
      booking = await prisma.booking.findUnique({
        where: { id },
        include: { driver: true, auditTrails: true },
      })
    } catch {
      booking = null
    }

    if (!booking) {
      return { status: 404, body: { success: false, error: "Booking not found" } }
    }
    if (!await canOperateBooking(authUser, booking)) {
      return { status: 403, body: { success: false, error: "You cannot verify handover for this trip" } }
    }
    if (booking.driverStage !== 5 || !booking.driverId || !["CONFIRMED", "IN_SERVICE"].includes(booking.status)) {
      return { status: 409, body: { success: false, error: "The trip is not awaiting handover" } }
    }

    if (!booking.handoverOtp || submittedOtp !== booking.handoverOtp) {
      return {
        status: 400,
        body: {
          success: false,
          error: "Invalid Handover OTP. Please ask the devotee for the 4-digit code shown on their screen.",
        },
      }
    }

    const verifiedAt = new Date()
    try {
      const updated = await (prisma.booking as any).update({
        where: { id, driverStage: 5, status: booking.status, driverId: booking.driverId },
        data: {
          handoverOtpVerified: true,
          handoverOtpVerifiedAt: verifiedAt,
          driverStage: 6, // Advance to Stage 6: Service Started / At Altar
          status: "IN_SERVICE",
          auditTrails: {
            create: {
              actorRole: authUser!.dbRole,
              actorName: authUser!.name,
              actorId: authUser!.userId,
              action: "HANDOVER_VERIFIED" as any,
              remark: "Customer handover verified.",
            },
          },
        },
        include: { driver: true, auditTrails: true },
      })

      const formatted = formatBooking(updated)
      wsHub.broadcastToChannel(`channel:booking:${id}`, "HANDOVER_VERIFIED", {
        bookingId: id,
        stage: 6,
        status: "In Service",
        verifiedAt: verifiedAt.toISOString(),
      })
      wsHub.broadcastToChannel(`channel:booking:${id}`, "STAGE_CHANGED", {
        bookingId: id,
        stage: 6,
        status: "In Service",
      })
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", {
        booking: formatted,
      })

      return {
        status: 200,
        body: {
          success: true,
          message: "Animal handover verified successfully! Ceremony started.",
          booking: formatted,
        },
      }
    } catch (err: any) {
      console.error("[verify-handover-otp] DB error:", err?.message)
      return { status: 500, body: { success: false, error: err?.message || "Failed to verify OTP" } }
    }
  }

  const handoverBovineMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/handover-bovine$/)
  if (method === "POST" && handoverBovineMatch) {
    const denied = requireRole("manager", "admin", "super_admin")
    if (denied) return denied
    const id = handoverBovineMatch[1]
    try {
      const existing = await prisma.booking.findUnique({ where: { id }, include: { driver: true, auditTrails: true } })
      if (!existing) return { status: 404, body: { error: "Booking not found" } }
      if (!await canOperateBooking(authUser, existing)) return { status: 403, body: { error: "Booking is outside your portfolio" } }
      const current = formatBooking(existing)
      if (current.bovineHandedOver) return { status: 200, body: { success: true, booking: current } }
      if (existing.status !== "CONFIRMED" || existing.driverStage !== 1 || !existing.driverId) {
        return { status: 409, body: { error: "Assign a driver and confirm the booking before boarding" } }
      }
      const actor = await prisma.user.findUnique({ where: { id: authUser!.userId } })
      if (!actor?.isActive) return { status: 403, body: { error: "An active staff account is required" } }

      const updated = await prisma.booking.update({
        where: { id, status: "CONFIRMED", driverStage: 1, driverId: existing.driverId },
        data: {
          driverStage: 2,
          auditTrails: { create: {
            actorId: actor.id, actorRole: actor.role, actorName: actor.name,
            action: "STAGE_ADVANCED", remark: "Animal handed over to the assigned driver.",
          } },
        },
        include: { driver: true, auditTrails: true },
      })
      const booking = formatBooking(updated)
      wsHub.broadcastToChannel(`channel:booking:${id}`, "BOOKING_UPDATED", { booking })
      return { status: 200, body: { success: true, booking } }
    } catch (err: any) {
      if (err?.code === "P2025") return { status: 409, body: { error: "The trip has already changed. Refresh and try again." } }
      console.error("[handover-bovine]", err)
      return { status: 503, body: { error: "Could not save the boarding confirmation" } }
    }
  }

  // POST /api/bookings/:id/telemetry
  const telemetryMatch = pathname.match(/^\/api\/bookings\/([^/]+)\/telemetry$/)
  if (method === "POST" && telemetryMatch) {
    const denied = requireRole("driver", "admin", "super_admin", "manager")
    if (denied) return denied
    const id = telemetryMatch[1]
    const tick: GpsTickPayload = {
      bookingId: id,
      lat: body.lat,
      lng: body.lng,
      bearing: body.bearing || 0,
      speedKmh: body.speedKmh || 0,
      etaMinutes: body.etaMinutes || 0,
      distanceRemainingKm: body.distanceRemainingKm || 0,
      stage: body.stage || 4,
      stageLabel: body.stageLabel || "Live Driver Phone GPS",
      timestamp: Date.now(),
    }
    // Store in live cache for 1-minute poller
    driverLiveLocations.set(id, {
      ...tick,
      lastUpdated: new Date().toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    })
    wsHub.broadcastToChannel(`channel:booking:${id}`, "GPS_TICK", tick)
    return { status: 200, body: { ok: true, tick } }
  }

  // GET /api/bookings/:id/driver-location
  const driverLocMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/driver-location$/,
  )
  if (method === "GET" && driverLocMatch) {
    const id = driverLocMatch[1]
    if (!authUser || !canUseLiveTracking(authUser)) {
      return { status: 403, body: { error: "Live tracking is not enabled for this role" } }
    }
    const accessBooking = await prisma.booking.findUnique({ where: { id } })
    if (!accessBooking) return { status: 404, body: { error: "Booking not found" } }
    if (!canAccessBooking(authUser, accessBooking as any)) {
      return { status: 403, body: { error: "You are not authorized to track this booking" } }
    }
    const live = driverLiveLocations.get(id)
    if (live) {
      return { status: 200, body: { ok: true, location: live } }
    }

    // Fallback based on database booking
    const b = accessBooking
    if (!b) return { status: 404, body: { error: "Booking not found" } }

    const gosalaCoords: Record<string, [number, number]> = {
      "Shri Krishna Gaushala": [18.5074, 73.8077],
      "Nandini Goseva Sadan": [18.559, 73.7868],
      "Gopal Gaushala Trust": [18.5482, 73.9034],
      "Vrindavan Goshala": [18.4967, 73.9417],
      "Kamdhenu Seva Kendra": [18.5987, 73.7628],
    }
    const origin = gosalaCoords[b.gosalaName] || [18.5074, 73.8077]
    const dest = [origin[0] + 0.035, origin[1] + 0.045]
    const stage = b.driverStage
    const isEnRoute = stage >= 4 && stage < 7
    const pos =
      stage >= 5
        ? dest
        : isEnRoute
          ? [(origin[0] + dest[0]) / 2, (origin[1] + dest[1]) / 2]
          : origin
    const distRemaining = isEnRoute
      ? Math.round(b.distanceKm * 0.4 * 10) / 10
      : stage >= 5
        ? 0
        : b.distanceKm

    const fallbackLoc = {
      bookingId: id,
      lat: pos[0],
      lng: pos[1],
      bearing: isEnRoute ? 45 : 0,
      speedKmh: isEnRoute ? 32 : 0,
      etaMinutes: isEnRoute
        ? Math.max(1, Math.round((distRemaining / 32) * 60))
        : 0,
      distanceRemainingKm: distRemaining,
      stage,
      stageLabel:
        stage >= 7
          ? "Completed"
          : stage >= 5
            ? "Arrived"
            : isEnRoute
              ? "En Route"
              : "Preparing",
      lastUpdated: new Date().toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
      timestamp: Date.now(),
    }
    return { status: 200, body: { ok: true, location: fallbackLoc } }
  }

  // GET /api/bookings/:id/customer-details
  const customerDetailsMatch = pathname.match(
    /^\/api\/bookings\/([^/]+)\/customer-details$/,
  )
  if (method === "GET" && customerDetailsMatch) {
    const id = customerDetailsMatch[1]
    let b: any = null
    try {
      b = await prisma.booking.findUnique({
        where: { id },
        include: {
          customer: true,
          gosala: true,
          animal: true,
          driver: true,
          auditTrails: true,
        },
      })
    } catch {
      b = null
    }

    if (!b) return { status: 404, body: { error: "Booking not found" } }
    if (!authUser || !canAccessBooking(authUser, b as any)) {
      return { status: 403, body: { error: "You are not authorized to view this customer data" } }
    }

    let totalBookings = 1
    try {
      if (b.customerId) {
        totalBookings = await prisma.booking.count({
          where: { customerId: b.customerId },
        })
      }
    } catch {}

    const dossier = {
      bookingId: b.id,
      customer: {
        id: b.customer?.id || b.customerId || "CUST-101",
        name: b.customerName || b.customer,
        phone: b.customerPhone || b.phone,
        email:
          (b as any).customerEmail ||
          b.customer?.email ||
          `${(b.customerName || b.customer || "devotee").toLowerCase().replace(/\s+/g, ".")}@gmail.com`,
        memberSince:
          (b as any).devoteeSince ||
          (b.customer?.createdAt
            ? new Date(b.customer.createdAt).toLocaleDateString("en-IN", {
                month: "short",
                year: "numeric",
              })
            : "Aug 2024"),
        idType: "Aadhaar / National ID Card",
        idNumber: (b as any).aadhaarNumber || "XXXX-XXXX-4912",
        idStatus: "Verified Devotee",
        totalBookingsCount: Math.max(1, totalBookings || 4),
        gotra: (b as any).devoteeGotra || "Kashyapa",
        familyMembers:
          (b as any).devoteeFamilyMembers || "Ananya (Self), Rajesh (Husband)",
      },
      ceremony: {
        ritualPurpose:
          (b as any).ritualPurpose || "Griha Pravesh & Kamadhenu Puja",
        animal: b.animalName || b.animal,
        animalType:
          b.animalType === "COW" || b.animalType === "Cow"
            ? "Cow"
            : b.animalType === "BULL" || b.animalType === "Bull"
              ? "Bull"
              : "Calf",
        gosala: b.gosalaName || b.gosala,
        date: normalizeDateStr(b.bookingDate || b.date),
        timeSlot: `${b.startTime || b.start} - ${b.endTime || b.end}`,
        durationMin: b.durationMin,
        serviceAddress: b.address,
        distanceKm: b.distanceKm,
        specialInstructions:
          (b as any).specialInstructions ||
          "Ground-floor portico ready, clean water bucket and sacred green grass feeding protocol.",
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
        transactionRef: `UPI-TXN-${b.id.replace("-", "")}`,
      },
      logistics: {
        driver: b.driver?.name || b.driver || null,
        driverStage: b.driverStage ?? 0,
        status: toFrontendStatus(b.status),
      },
    }

    return { status: 200, body: { ok: true, details: dossier } }
  }

  // GET /api/managers
  if (method === "GET" && pathname === "/api/managers") {
    try {
      let managerUsers = await prisma.user.findMany({
        where: { role: "GOSALA_MANAGER" },
        include: {
          managerAssignments: {
            include: {
              gosala: {
                include: { animals: true },
              },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      })

      managerUsers = managerUsers.filter((user) => !metadataObject(user.metadata).archivedAt)
      if (authUser?.role === "manager") {
        managerUsers = managerUsers.filter(
          (u: any) =>
            u.id === authUser.userId ||
            u.email?.toLowerCase() === authUser.email?.toLowerCase(),
        )
      } else if (authUser?.role === "admin") {
        const adminEmail = (authUser.email || "").toLowerCase().trim()
        const adminId = authUser.userId || ""

        // Get Gaushalas strictly governed by this Operations Admin
        const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } })
        const myGosalaIds = allGosalas
          .filter((g: any) => {
            const meta = (g.metadata && typeof g.metadata === "object") ? (g.metadata as any) : getGosalaMeta(g.id, g.name)
            const gEmail = (g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "").toLowerCase().trim()
            const gAdminId = g.adminId || meta.adminId

            // Deny if assigned to another admin
            if (gAdminId && adminId && gAdminId !== adminId) return false
            if (gEmail && adminEmail && gEmail !== adminEmail) return false

            const idMatch = Boolean(adminId && gAdminId === adminId)
            const emailMatch = Boolean(adminEmail && gEmail === adminEmail)
            return idMatch || emailMatch
          })
          .map((g: any) => g.id)

        if (myGosalaIds.length === 0) {
          return { status: 200, body: { managers: [] } }
        }

        // Operational Admin can ONLY see managers assigned to their maintained Gaushalas (with whom they share money)
        managerUsers = managerUsers
          .filter((u: any) => {
            if (!u.managerAssignments || u.managerAssignments.length === 0) return false
            return u.managerAssignments.some((ma: any) => myGosalaIds.includes(ma.gosalaId))
          })
          .map((u: any) => ({
            ...u,
            managerAssignments: (u.managerAssignments || []).filter((ma: any) => myGosalaIds.includes(ma.gosalaId)),
          }))
      } else if (authUser?.role === "super_admin") {
        const portfolioFilter = query.get("portfolio") || query.get("admin")
        if (portfolioFilter && portfolioFilter !== "All" && portfolioFilter !== "all") {
          const filterLower = portfolioFilter.toLowerCase()
          managerUsers = managerUsers.filter((u: any) => {
            if (!u.managerAssignments || u.managerAssignments.length === 0) return true
            return u.managerAssignments.some((ma: any) => {
              const meta = getGosalaMeta(ma.gosalaId || "", ma.gosala?.name || "")
              const govName = (ma.gosala?.adminName || meta.governingAdminName || meta.adminName || "").toLowerCase()
              const govEmail = (ma.gosala?.adminEmail || meta.governingAdminEmail || "").toLowerCase()
              const govId = ma.gosala?.adminId || meta.adminId || ""
              return govName.includes(filterLower) || govEmail.includes(filterLower) || govId === portfolioFilter
            })
          })
        }
      }

      return {
        status: 200,
        body: { managers: managerUsers.map(formatManagerUser) },
      }
    } catch (err: any) {
      console.warn("Error fetching managers:", err?.message)
      return { status: 200, body: { managers: [] } }
    }
  }

  // POST /api/managers
  if (method === "POST" && pathname === "/api/managers") {
    try {
      const rawGosalas: string[] = Array.isArray(body.gosalas) ? body.gosalas : body.gosala ? [body.gosala] : []
      if (authUser?.role === "admin") {
        const portfolio = await gosalasFor(authUser)
        if (!rawGosalas.length || rawGosalas.some((key) => !portfolio.some((g) => g.id === key || g.name === key))) {
          return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } }
        }
      }
      const email = (body.email || `manager_${Date.now()}@gomaa.in`).trim().toLowerCase()
      const cleanName = (body.name || "Gaushala Manager").trim()
      const cleanPhone = (body.phone || "+91 98000 00000").trim()

      let user = await prisma.user.findFirst({
        where: {
          OR: [
            { email: { equals: email, mode: "insensitive" } },
            ...(body.id ? [{ id: body.id }] : []),
          ],
        },
      })
      if (user && (user.role !== "GOSALA_MANAGER" || !await canManageCustodian(authUser, user.id))) {
        return { status: 403, body: { ok: false, error: "This account is outside your manager portfolio" } }
      }

      const rawPassword = typeof body.password === "string" ? body.password.trim() : ""
      if (rawPassword && !isPasswordHash(rawPassword) && rawPassword.length < 8) {
        return { status: 400, body: { error: "Passwords must be at least 8 characters" } }
      }
      const securePassword = rawPassword
        ? (isPasswordHash(rawPassword) ? rawPassword : hashPassword(rawPassword))
        : undefined

      if (!user) {
        if (!securePassword) {
          return { status: 400, body: { error: "An initial password of at least 8 characters is required" } }
        }
        const uniqueId = await generateGuaranteedUniqueId("GOSALA_MANAGER", cleanPhone)
        user = await prisma.user.create({
          data: {
            uniqueId,
            name: cleanName,
            email,
            phone: cleanPhone,
            role: "GOSALA_MANAGER",
            isActive: body.status !== "Inactive",
            password: securePassword,
          },
        })
      } else {
        if (!user.uniqueId) {
          const uniqueId = await generateGuaranteedUniqueId("GOSALA_MANAGER", cleanPhone)
          try {
            await prisma.user.update({
              where: { id: user.id },
              data: { uniqueId },
            })
            user.uniqueId = uniqueId
          } catch {}
        }
        user = await prisma.user.update({
          where: { id: user.id },
          data: {
            name: cleanName,
            phone: cleanPhone,
            role: "GOSALA_MANAGER",
            isActive: body.status !== "Inactive",
            ...(securePassword ? { password: securePassword } : {}),
          },
        })
      }

      // Initialize wallet for manager
      try {
        await getOrCreateWallet(user.id)
      } catch {}

      // Determine target Gaushalas (supports multiple or single)
      for (const gNameOrId of rawGosalas) {
        if (!gNameOrId || gNameOrId === "Unassigned") continue
        const targetGosala = await prisma.gosala.findFirst({
          where: {
            OR: [{ id: gNameOrId }, { name: gNameOrId }],
          },
        })
        if (!targetGosala) {
          if (authUser?.role === "admin") {
            return {
              status: 403,
              body: {
                ok: false,
                error: `Forbidden: Gaushala "${gNameOrId}" is outside your operational portfolio`,
              },
            }
          }
          continue
        }
        if (targetGosala) {
          // Relieve any prior managers for this Gaushala to enforce 1:1 invariant
          await prisma.gosalaManagerAssignment.deleteMany({
            where: {
              gosalaId: targetGosala.id,
              NOT: { userId: user.id },
            },
          })
          await prisma.gosalaManagerAssignment.upsert({
            where: {
              userId_gosalaId: {
                userId: user.id,
                gosalaId: targetGosala.id,
              },
            },
            create: {
              userId: user.id,
              gosalaId: targetGosala.id,
              region: body.region || targetGosala.region,
              status: "Active",
            },
            update: {
              status: "Active",
            },
          })
          const canonicalMgrId = user.uniqueId || (user.id.startsWith("MGR-") ? user.id : `MGR-${user.id.slice(0, 8)}`)
          saveGosalaMeta(targetGosala.id, targetGosala.name, {
            managerId: canonicalMgrId,
            managerName: user.name,
            caretaker: user.name,
            isActingManager: false,
            actAsManagerMyself: false,
          })
        }
      }

      const updatedUser = await prisma.user.findUnique({
        where: { id: user.id },
        include: {
          managerAssignments: {
            include: {
              gosala: {
                include: { animals: true },
              },
            },
          },
        },
      })

      return { status: 201, body: { manager: formatManagerUser(updatedUser) } }
    } catch (err: any) {
      console.error("Error creating manager in DB:", err)
      return { status: 500, body: { error: err.message || "Failed to create manager" } }
    }
  }

  // PUT /api/managers/:id
  const putMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)$/)
  if (method === "PUT" && putMgrMatch) {
    const id = putMgrMatch[1]
    const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id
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
          { name: id },
        ],
      },
    })
    if (!user) return { status: 404, body: { error: "Manager user not found" } }
    if (!await canManageCustodian(authUser, user.id)) {
      return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } }
    }
    const targetGosalas: string[] = Array.isArray(body.gosalas) ? body.gosalas : body.gosala ? [body.gosala] : []
    if (authUser?.role === "admin" && targetGosalas.length) {
      const portfolio = await gosalasFor(authUser)
      if (targetGosalas.some((key) => !portfolio.some((g) => g.id === key || g.name === key))) {
        return { status: 403, body: { ok: false, error: "Choose Gaushalas in your operational portfolio" } }
      }
    }
    const raw = typeof body.password === "string" ? body.password.trim() : ""
    if (raw && !isPasswordHash(raw) && raw.length < 8) {
      return { status: 400, body: { error: "Passwords must be at least 8 characters" } }
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        name: body.name || user.name,
        email: body.email || user.email,
        phone: body.phone || user.phone,
        isActive: body.isActive !== undefined ? Boolean(body.isActive) : user.isActive,
        password: raw ? (isPasswordHash(raw) ? raw : hashPassword(raw)) : undefined,
      },
    })

    // If gosalas array was provided, sync assignments!
    if (body.gosalas !== undefined || body.gosala !== undefined) {
      // Delete existing assignments for this user
      await prisma.gosalaManagerAssignment.deleteMany({
        where: { userId: user.id },
      })

      // Relieve this user from any Gaushalas that are not in targetGosalas
      try {
        const allActiveGosalas = await prisma.gosala.findMany({ where: { isActive: true } })
        const uId = user.id
        const uCleanId = uId.startsWith("MGR-") ? uId.replace(/^MGR-/, "") : uId
        for (const g of allActiveGosalas) {
          const meta = getGosalaMeta(g.id, g.name)
          const isMgr = meta.managerId === uId || meta.managerId === `MGR-${uCleanId.slice(0, 4)}` || meta.managerId === uCleanId
          if (isMgr) {
            const isRetained = targetGosalas.some(tg => tg === g.id || tg.toLowerCase() === g.name.toLowerCase())
            if (!isRetained) {
              saveGosalaMeta(g.id, g.name, {
                managerId: "",
                managerName: "None (Admin Custody)",
                caretaker: "None (Admin Custody)",
                isActingManager: true,
                actAsManagerMyself: true,
              })
            }
          }
        }
      } catch {}

      // Re-create new assignments with single-custodian enforcement
      for (const gNameOrId of targetGosalas) {
        if (!gNameOrId || gNameOrId === "Unassigned") continue
        const targetGosala = await prisma.gosala.findFirst({
          where: {
            OR: [{ id: gNameOrId }, { name: gNameOrId }],
          },
        })
        if (!targetGosala) {
          if (authUser?.role === "admin") {
            return {
              status: 403,
              body: {
                ok: false,
                error: `Forbidden: Gaushala "${gNameOrId}" is outside your operational portfolio`,
              },
            }
          }
          continue
        }
        if (targetGosala) {
          // Relieve any other manager who was previously assigned to this Gaushala
          await prisma.gosalaManagerAssignment.deleteMany({
            where: {
              gosalaId: targetGosala.id,
              NOT: { userId: user.id },
            },
          })
          await prisma.gosalaManagerAssignment.create({
            data: {
              userId: user.id,
              gosalaId: targetGosala.id,
              region: body.region || targetGosala.region,
              status: "Active",
            },
          })
          const canonicalMgrId = user.uniqueId || (user.id.startsWith("MGR-") ? user.id : `MGR-${user.id.slice(0, 8)}`)
          saveGosalaMeta(targetGosala.id, targetGosala.name, {
            managerId: canonicalMgrId,
            managerName: user.name,
            caretaker: user.name,
            isActingManager: false,
            actAsManagerMyself: false,
          })
        }
      }
    }

    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true },
            },
          },
        },
      },
    })

    return { status: 200, body: { ok: true, manager: formatManagerUser(updatedUser) } }
  }

  // PATCH /api/managers/:id/toggle
  const toggleMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)\/toggle$/)
  if (method === "PATCH" && toggleMgrMatch) {
    const id = toggleMgrMatch[1]
    const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id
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
          { name: id },
        ],
      },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true },
            },
          },
        },
      },
    })
    if (!user)
      return { status: 404, body: { error: "Manager assignment not found" } }
    if (!await canManageCustodian(authUser, user.id)) {
      return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } }
    }

    const nextActive = !user.isActive
    await prisma.user.update({
      where: { id: user.id },
      data: { isActive: nextActive },
    })

    await prisma.gosalaManagerAssignment.updateMany({
      where: { userId: user.id },
      data: { status: nextActive ? "Active" : "Inactive" },
    })

    const updatedUser = await prisma.user.findUnique({
      where: { id: user.id },
      include: {
        managerAssignments: {
          include: {
            gosala: {
              include: { animals: true },
            },
          },
        },
      },
    })

    return { status: 200, body: { manager: formatManagerUser(updatedUser) } }
  }

  // DELETE /api/managers/:id
  const delMgrMatch = pathname.match(/^\/api\/managers\/([^/]+)$/)
  if (method === "DELETE" && delMgrMatch) {
    try {
      const rawParam = delMgrMatch[1]
      const id = decodeURIComponent(rawParam).trim()
      const cleanId = id.startsWith("MGR-") ? id.replace(/^MGR-/, "") : id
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
            { name: { equals: id, mode: "insensitive" } },
          ],
        },
      })
      if (user && !await canManageCustodian(authUser, user.id)) {
        return { status: 403, body: { ok: false, error: "This manager is outside your operational portfolio" } }
      }
      if (user) await archiveAccount(user.id)
      return { status: 200, body: { success: true } }
    } catch (err: any) {
      console.error("[DELETE /api/managers/:id] Error deleting manager:", err?.message)
      return { status: 500, body: { error: err?.message || "Failed to delete manager" } }
    }
  }

  // GET /api/pricing-config
  if (method === "GET" && (pathname === "/api/pricing-config" || pathname === "/api/pricing/config")) {
    try {
      let cfg = await prisma.masterPricingConfig.findFirst()
      if (!cfg) {
        cfg = await prisma.masterPricingConfig.create({
          data: {
            id: 1,
            standardMin: 60,
            extraUnitMin: 30,
            extraUnitRate: 500,
            freeKm: 5.0,
            perKm: 50.0,
            taxPct: 12.0,
            commissionPct: DEFAULT_PLATFORM_BP / 100,
            maxDurationMin: 240,
            bufferMin: 30,
            rounding: "Nearest ₹10",
            updatedByRole: "SUPER_ADMIN",
            updatedByName: "Super Admin",
          },
        })
      }
      const { platformBp } = await getWalletConfig()
      return { status: 200, body: { config: { ...cfg, commissionPct: platformBp / 100 } } }
    } catch (err: any) {
      console.warn("[GET /api/pricing-config] DB fallback notice:", err?.message)
      return {
        status: 200,
        body: {
          config: {
            id: 1,
            standardMin: 60,
            extraUnitMin: 30,
            extraUnitRate: 500,
            freeKm: 5.0,
            perKm: 50.0,
            taxPct: 12.0,
            commissionPct: DEFAULT_PLATFORM_BP / 100,
            maxDurationMin: 240,
            bufferMin: 30,
            rounding: "Nearest ₹10",
            samagriGaushalaCutPct: 90.0,
            transportPassThroughPct: 100.0,
            autoSweepEnabled: true,
            disbursementCycle: "CONTINUOUS_T_PLUS_ONE",
            autoSweepHour: 23,
            autoSweepMinute: 59,
            updatedByRole: "SUPER_ADMIN",
            updatedByName: "Super Admin",
          },
        },
      }
    }
  }

  // PUT or PATCH /api/pricing-config (Strictly Super Admin Only - PDF Role Invariant)
  if (
    (method === "PUT" || method === "PATCH") &&
    (pathname === "/api/pricing-config" || pathname === "/api/pricing/config")
  ) {
    if (authUser?.role !== "super_admin") {
      return {
        status: 403,
        body: {
          error:
            "Unauthorized: Super Admin is the sole authority for platform pricing and commission rules.",
        },
      }
    }

    const patch = body.patch || body
    if (patch.rounding !== undefined && !["Nearest ₹10", "Nearest ₹1", "Round up ₹50"].includes(patch.rounding)) {
      return { status: 400, body: { error: "Choose a supported distance rounding rule" } }
    }
    if (patch.maxRadiusKm !== undefined && (!Number.isInteger(patch.maxRadiusKm) || patch.maxRadiusKm < 1 || patch.maxRadiusKm > 500)) {
      return { status: 400, body: { error: "Service radius must be between 1 and 500 km" } }
    }
    try {
      const cfg = await runLedgerTx(async (tx) => {
        const platformBp = patch.commissionPct === undefined
          ? (await getWalletConfig(tx)).platformBp
          : (await setPlatformBp(Math.round(Number(patch.commissionPct) * 100), authUser, tx)).platformBp
        const commissionPct = platformBp / 100
        return tx.masterPricingConfig.upsert({
          where: { id: 1 },
          create: {
            id: 1,
            standardMin: Number(patch.standardMin) || 60,
            extraUnitMin: Number(patch.extraUnitMin) || 30,
            extraUnitRate: Number(patch.extraUnitRate) || 500,
            freeKm: Number(patch.freeKm) || 5.0,
            perKm: Number(patch.perKm) || 50.0,
            taxPct: Number(patch.taxPct) || 12.0,
            commissionPct,
            maxDurationMin: Number(patch.maxDurationMin) || 240,
            maxRadiusKm: patch.maxRadiusKm,
            bufferMin: Number(patch.bufferMin) || 30,
            rounding: patch.rounding || "Nearest ₹10",
            updatedByRole: "SUPER_ADMIN",
            updatedByName: authUser.name,
          },
          update: {
            standardMin: patch.standardMin !== undefined ? Number(patch.standardMin) : undefined,
            extraUnitMin: patch.extraUnitMin !== undefined ? Number(patch.extraUnitMin) : undefined,
            extraUnitRate: patch.extraUnitRate !== undefined ? Number(patch.extraUnitRate) : undefined,
            freeKm: patch.freeKm !== undefined ? Number(patch.freeKm) : undefined,
            perKm: patch.perKm !== undefined ? Number(patch.perKm) : undefined,
            taxPct: patch.taxPct !== undefined ? Number(patch.taxPct) : undefined,
            commissionPct,
            maxDurationMin: patch.maxDurationMin !== undefined ? Number(patch.maxDurationMin) : undefined,
            maxRadiusKm: patch.maxRadiusKm,
            bufferMin: patch.bufferMin !== undefined ? Number(patch.bufferMin) : undefined,
            rounding: patch.rounding || undefined,
            updatedByRole: "SUPER_ADMIN",
            updatedByName: authUser.name,
          },
        })
      })

      updateCachedPricingConfig(cfg)

      return { status: 200, body: { config: cfg } }
    } catch (err: any) {
      if (err instanceof LedgerError) {
        return { status: err.code === "CONFLICT" ? 409 : 400, body: { error: err.message } }
      }
      console.error("[PUT/PATCH /api/pricing-config] DB error:", err?.message)
      return { status: 500, body: { error: err?.message || "Failed to update pricing config" } }
    }
  }

  // GET /api/settlements
  if (method === "GET" && pathname === "/api/settlements") {
    try {
      let allowedGosalaNames: string[] | null = null

      if (authUser?.role === "manager") {
        const assignments = await prisma.gosalaManagerAssignment.findMany({
          where: { userId: authUser.userId, status: "Active" },
          include: { gosala: true },
        })
        const dbNames = assignments.map((a: any) => a.gosala?.name).filter(Boolean)
        const myAssigned = Array.from(new Set([...dbNames, ...(authUser.gosalaNames || [])]))
        if (myAssigned.length === 0) {
          return { status: 200, body: { settlements: [] } }
        }
        allowedGosalaNames = myAssigned
      } else if (authUser?.role === "admin") {
        const adminEmail = (authUser.email || "").toLowerCase().trim()
        const adminId = authUser.userId || ""
        const allGosalas = await prisma.gosala.findMany({ where: { isActive: true } })
        const myGosalaNames = allGosalas
          .filter((g: any) => {
            const meta = (g.metadata && typeof g.metadata === "object") ? (g.metadata as any) : getGosalaMeta(g.id, g.name)
            const gEmail = (g.adminEmail || meta.governingAdminEmail || meta.adminEmail || "").toLowerCase().trim()
            const gAdminId = g.adminId || meta.adminId

            if (gAdminId && adminId && gAdminId !== adminId) return false
            if (gEmail && adminEmail && gEmail !== adminEmail) return false

            return Boolean((adminId && gAdminId === adminId) || (adminEmail && gEmail === adminEmail))
          })
          .map((g: any) => g.name)

        if (myGosalaNames.length === 0) {
          return { status: 200, body: { settlements: [] } }
        }
        allowedGosalaNames = myGosalaNames
      }

      const batches = await prisma.settlementBatch.findMany({
        where: allowedGosalaNames ? { gosalaName: { in: allowedGosalaNames } } : {},
        orderBy: { createdAt: "desc" },
      })
      return { status: 200, body: { settlements: batches.map(formatSettlement) } }
    } catch (err: any) {
      console.warn("[GET /api/settlements] DB fallback notice:", err?.message)
      return { status: 200, body: { settlements: [] } }
    }
  }

  if (method === "POST" && ["/api/settlements/advance", "/api/settlements/batch-approve"].includes(pathname)) {
    return { status: 410, body: { error: "Use Treasury approvals to release funds through the wallet ledger" } }
  }

  // POST /api/settlements/sweep - Automated / On-Demand Payout Sweep Engine
  if (method === "POST" && pathname === "/api/settlements/sweep") {
    return {
      status: 410,
      body: { success: false, error: "Legacy payout sweep is disabled. Use wallet-backed settlement approvals." },
    }
  }

  // GET /api/settlements/schedule - Live schedule status & countdown
  if (method === "GET" && pathname === "/api/settlements/schedule") {
    try {
      const schedule = await getScheduleStatus()
      return { status: 200, body: { schedule } }
    } catch (err: any) {
      return {
        status: 500,
        body: { error: err?.message || "Failed to get schedule status" },
      }
    }
  }

  // POST /api/settlements/schedule/configure - Configure Auto-Sweep Preferences
  if (method === "POST" && pathname === "/api/settlements/schedule/configure") {
    try {
      const { autoSweepEnabled, disbursementCycle } = body
      await prisma.masterPricingConfig.upsert({
        where: { id: 1 },
        update: {
          ...(autoSweepEnabled !== undefined ? { autoSweepEnabled } : {}),
          ...(disbursementCycle ? { disbursementCycle } : {}),
          updatedAt: new Date(),
        },
        create: {
          id: 1,
          autoSweepEnabled: autoSweepEnabled ?? true,
          disbursementCycle: disbursementCycle || "CONTINUOUS_T_PLUS_ONE",
        },
      })

      if (autoSweepEnabled !== undefined || disbursementCycle) {
        updateCachedPricingConfig({
          ...(autoSweepEnabled !== undefined ? { autoSweepEnabled } : {}),
          ...(disbursementCycle ? { disbursementCycle } : {}),
        })
      }

      const schedule = await getScheduleStatus()
      return { status: 200, body: { success: true, schedule } }
    } catch (err: any) {
      return {
        status: 500,
        body: { error: err?.message || "Failed to update schedule config" },
      }
    }
  }

  // ----------------- GAUSHALAS DIRECTORY & PERSISTENCE -----------------
  // GET /api/gosalas
  if (method === "GET" && pathname === "/api/gosalas") {
    try {
      const dbGosalas = await prisma.gosala.findMany({
        where: { isActive: true },
        include: {
          animals: true,
          managers: {
            where: { status: "Active", user: { isActive: true } },
            include: { user: { select: { id: true, name: true, phone: true, email: true } } },
          },
        },
        orderBy: { createdAt: "asc" },
      })
      const formatted = dbGosalas.map((g: any) => {
        const meta = (g.metadata && typeof g.metadata === "object") ? sanitizeGosalaMeta(g.metadata) as any : getGosalaMeta(g.id, g.name)
        const lat =
          g.latitude !== null && g.latitude !== undefined
            ? Number(g.latitude)
            : meta.lat !== undefined
              ? Number(meta.lat)
              : g.lat !== undefined
                ? Number(g.lat)
                : undefined
        const lng =
          g.longitude !== null && g.longitude !== undefined
            ? Number(g.longitude)
            : meta.lng !== undefined
              ? Number(meta.lng)
              : g.lng !== undefined
                ? Number(g.lng)
                : undefined

        const assignedMgrs = (g.managers || []).map((m: any) => ({
          id: m.user.id.startsWith("MGR-")
            ? m.user.id
            : `MGR-${m.user.id.slice(0, 4)}`,
          rawUserId: m.user.id,
          name: m.user.name,
          phone: m.user.phone,
          email: m.user.email,
        }))

        const activeMgrId = meta.managerId || ""
        const activeMgrName = (meta.managerName || "").toLowerCase()
        const isUnderAdminCustody = Boolean(
          meta.isActingManager ||
          meta.actAsManagerMyself ||
          activeMgrName.includes("none") ||
          activeMgrName.includes("admin custody") ||
          activeMgrName.includes("acting custodian")
        )

        // Strict single-custodian filter for assignedManagers to prevent zombie associations
        const filteredAssignedMgrs = isUnderAdminCustody
          ? []
          : activeMgrId && !activeMgrId.startsWith("USER-")
            ? assignedMgrs.filter((m: any) =>
                m.id === activeMgrId ||
                m.rawUserId === activeMgrId ||
                activeMgrId.includes(m.rawUserId) ||
                m.id.includes(activeMgrId),
              )
            : activeMgrName && !activeMgrName.includes("none") && !activeMgrName.includes("acting")
              ? assignedMgrs.filter((m: any) => m.name.toLowerCase() === activeMgrName)
              : assignedMgrs

        const primaryAssigned = filteredAssignedMgrs[0] || (isUnderAdminCustody ? undefined : assignedMgrs[0])
        const govRole = meta.governingAdminRole || (g.adminId?.startsWith("USER-SA") ? "super_admin" : "admin")
        const govName = g.adminName || meta.governingAdminName || (govRole === "super_admin" ? "Super Admin" : "Operations Admin")
        const govEmail = g.adminEmail || meta.governingAdminEmail || meta.adminEmail || ""

        return {
          ...meta,
          ...g,
          metadata: meta,
          id: g.id,
          name: g.name,
          baseCowPrice: g.baseCowPrice ?? meta.baseCowPrice ?? 3500,
          baseBullPrice: g.baseBullPrice ?? meta.baseBullPrice ?? 4000,
          baseCalfPrice: g.baseCalfPrice ?? meta.baseCalfPrice ?? 2500,
          baseBuffaloPrice: g.baseBuffaloPrice ?? meta.baseBuffaloPrice ?? 3800,
          basePairPrice: g.basePairPrice ?? meta.basePairPrice ?? 4800,
          partnershipTier: g.partnershipTier ?? meta.partnershipTier ?? "STANDARD",
          commissionType: isFixedCommission(g.commissionType ?? meta.commissionType) ? "fixed" : "percentage",
          commissionValue:
            g.commissionValue !== null && g.commissionValue !== undefined
              ? Number(g.commissionValue)
              : meta.commissionValue !== null && meta.commissionValue !== undefined
                ? Number(meta.commissionValue)
                : meta.customCommissionPct !== null && meta.customCommissionPct !== undefined
                  ? Number(meta.customCommissionPct)
                  : undefined,
          customCommissionFlat: isFixedCommission(g.commissionType ?? meta.commissionType)
            ? g.commissionValue ?? meta.customCommissionFlat ?? 400
            : undefined,
          customCommissionPct: isFixedCommission(g.commissionType ?? meta.commissionType) ? undefined :
            g.commissionValue !== null && g.commissionValue !== undefined
              ? Number(g.commissionValue)
              : meta.customCommissionPct !== null && meta.customCommissionPct !== undefined
                ? Number(meta.customCommissionPct)
                : undefined,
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
          managerName: isUnderAdminCustody
            ? meta.managerName || "None (Admin Custody)"
            : meta.managerName || primaryAssigned?.name || "None (Admin Acting)",
          managerId: isUnderAdminCustody
            ? ""
            : meta.managerId || primaryAssigned?.id || "",
          caretaker: meta.caretaker || primaryAssigned?.name || "Caretaker In-Charge",
          governingAdminRole: govRole,
          governingAdminName: govName,
          governingAdminEmail: govEmail,
          adminId: g.adminId || meta.adminId || (govRole === "super_admin" ? "USER-SA-001" : ""),
          adminName: g.adminName || meta.adminName || govName,
          adminEmail: govEmail,
          items: Array.isArray(meta.items) ? meta.items : (Array.isArray(g.items) ? g.items : undefined),
        }
      })

      // Multi-tenant isolation based on JWT authUser
      let scopedGosalas = formatted
      if (authUser?.role === "manager") {
        const mgrUserId = authUser.userId || ""
        const mgrEmail = (authUser.email || "").toLowerCase().trim()
        const mgrName = (authUser.name || "").toLowerCase().trim()

        scopedGosalas = formatted.filter((g: any) => {
          if (g.isActingManager || g.actAsManagerMyself) return false

          const mgrMatch = g.assignedManagers?.some((m: any) =>
            (m.rawUserId && m.rawUserId === mgrUserId) ||
            (m.id && m.id === mgrUserId) ||
            (m.email && m.email.toLowerCase().trim() === mgrEmail)
          )
          const metaMatch = Boolean(
            (g.managerId && (g.managerId === mgrUserId || g.managerId === `MGR-${mgrUserId.slice(0, 4)}`)) ||
            (g.managerName && mgrName && g.managerName.toLowerCase().trim() === mgrName)
          )
          const idMatch = Boolean(authUser.gosalaIds?.includes(g.id))
          const nameMatch = Boolean(authUser.gosalaNames?.some((gn: string) =>
            g.name.trim().toLowerCase() === gn.trim().toLowerCase()
          ))
          return mgrMatch || metaMatch || idMatch || nameMatch
        })
      } else if (authUser?.role === "admin") {
        const allowedIds = new Set(authUser.gosalaIds || [])
        const allowedNames = new Set((authUser.gosalaNames || []).map((name) => name.trim().toLowerCase()))
        const userEmail = (authUser.email || "").trim().toLowerCase()
        const userId = (authUser.userId || "").trim().toLowerCase()

        // Strict isolation: only Gaushalas assigned to or governed by this Operations Admin
        scopedGosalas = formatted.filter((g: any) => {
          const gGovEmail = String(g.governingAdminEmail || g.adminEmail || "").trim().toLowerCase()
          const gAdminId = String(g.adminId || "").trim().toLowerCase()

          // If another admin is explicitly assigned, strictly deny (even if an old JWT had this ID)
          if (gAdminId) return gAdminId === userId
          if (gGovEmail) return gGovEmail === userEmail

          const idMatch = allowedIds.has(g.id)
          const nameMatch = allowedNames.has(String(g.name).trim().toLowerCase())
          return idMatch || nameMatch
        })
      } else if (authUser?.role === "super_admin") {
        // Super Admin has global oversight across all Operations Admins and Gaushalas!
        scopedGosalas = formatted
      }

      return { status: 200, body: { ok: true, gosalas: scopedGosalas } }
    } catch (err: any) {
      console.warn("Error fetching gosalas from database:", err?.message)
      return { status: 200, body: { ok: true, gosalas: [] } }
    }
  }

  // POST /api/gosalas
  if (method === "POST" && pathname === "/api/gosalas") {
    if (!authUser || !["super_admin", "admin"].includes(authUser.role)) {
      return { status: 403, body: { ok: false, error: "Only platform administrators can register new Gaushalas" } }
    }
    const name = typeof body.name === "string" ? body.name.trim() : ""
    const region = typeof body.region === "string" ? body.region.trim() : ""
    const address = typeof body.address === "string" ? body.address.trim() : ""
    if (!name || !region || !address) return { status: 400, body: { error: "Name, region, and address are required" } }
    const newManager = body.newManager?.name ? body.newManager : null
    if (newManager && String(newManager.password || "").trim().length < 8) {
      return { status: 400, body: { error: "A new manager needs a password of at least 8 characters" } }
    }

    const requestedAdmin = authUser.role === "super_admin" ? body.adminId || body.governingAdminEmail : null
    const portfolio = authUser.role === "admin" ? await gosalasFor(authUser) : null
    try {
      const managerUniqueId = newManager ? await generateGuaranteedUniqueId("GOSALA_MANAGER", String(newManager.phone || "")) : undefined
      const gosala = await runLedgerTx(async (tx) => {
        const admin = requestedAdmin && !["USER-SA-001", "USER-SA-SUPERADMIN", authUser.email].includes(requestedAdmin)
          ? await tx.user.findFirst({
            where: { isActive: true, role: { in: ["OPERATIONS_ADMIN", "SUPER_ADMIN"] },
              OR: [{ id: requestedAdmin }, { email: { equals: requestedAdmin, mode: "insensitive" } }] },
          })
          : await tx.user.findUnique({ where: { id: authUser.userId } })
        if (!admin?.isActive || !["OPERATIONS_ADMIN", "SUPER_ADMIN"].includes(admin.role)) {
          throw new LedgerError("Choose an active governing administrator", "INVALID")
        }

        const acting = !newManager && Boolean(body.isActingManager ?? body.actAsManagerMyself ?? !body.managerId)
        let manager = null
        if (newManager) {
          const email = String(newManager.email || "").trim().toLowerCase()
          if (!email) throw new LedgerError("A manager email is required", "INVALID")
          manager = await tx.user.create({
            data: { email, name: String(newManager.name).trim(), phone: String(newManager.phone || "").trim(),
              role: "GOSALA_MANAGER", uniqueId: managerUniqueId, password: hashPassword(String(newManager.password).trim()) },
          })
        } else if (body.managerId && !acting) {
          const managerKey = String(body.managerId)
          const managers = await tx.user.findMany({
            where: { role: "GOSALA_MANAGER", isActive: true, OR: [
              { id: managerKey }, { uniqueId: managerKey },
              ...(managerKey.startsWith("MGR-") ? [{ id: { startsWith: managerKey.slice(4) } }] : []),
            ] },
            include: { managerAssignments: true }, take: 2,
          })
          if (managers.length !== 1) throw new LedgerError("Choose one active manager by ID", "INVALID")
          if (portfolio && managers[0].managerAssignments.some((row) => !portfolio.some((g) => g.id === row.gosalaId))) {
            throw new LedgerError("The manager is assigned outside your portfolio", "CONFLICT")
          }
          manager = managers[0]
        }

        const metadata = {
          ...sanitizeGosalaMeta(body),
          adminId: admin.id, adminName: admin.name, governingAdminName: admin.name,
          governingAdminEmail: admin.email, governingAdminRole: admin.role === "SUPER_ADMIN" ? "super_admin" : "admin",
          isActingManager: acting, actAsManagerMyself: acting,
          managerId: acting ? admin.id : manager?.id ?? "",
          managerName: acting ? `${admin.name} (Acting Manager)` : manager?.name ?? "",
        }
        const created = await tx.gosala.create({
          data: {
            name, region, address,
            contactPhone: typeof body.contactPhone === "string" ? body.contactPhone : "",
            contactEmail: typeof body.email === "string" ? body.email : typeof body.contactEmail === "string" ? body.contactEmail : "",
            latitude: body.latitude ?? body.lat ?? null,
            longitude: body.longitude ?? body.lng ?? null,
            adminId: admin.id, adminEmail: admin.email, adminName: admin.name,
            metadata: metadata as any,
          },
        })
        if (manager) {
          await tx.gosalaManagerAssignment.create({ data: { gosalaId: created.id, userId: manager.id, region } })
        }
        return { ...metadata, ...created, lat: created.latitude, lng: created.longitude }
      })
      wsHub.broadcastToChannel("channel:gosalas", "GOSALA_REGISTERED", { gosalaId: gosala.id })
      return { status: 201, body: { ok: true, gosala } }
    } catch (err: any) {
      if (err?.code === "P2002") return { status: 409, body: { error: "This Gaushala name or manager email is already registered" } }
      if (err instanceof LedgerError) return { status: err.code === "CONFLICT" ? 409 : 400, body: { error: err.message } }
      console.error("[gosalas] Registration failed", err)
      return { status: 503, body: { error: "Gaushala registration could not be saved" } }
    }
  }

  // PUT /api/gosalas/:id
  const putGosalaMatch = pathname.match(/^\/api\/gosalas\/([^/]+)$/)
  if (method === "PUT" && putGosalaMatch) {
    if (!authUser || !["super_admin", "admin", "manager"].includes(authUser.role)) {
      return { status: 403, body: { ok: false, error: "Insufficient privileges to modify sanctuary records" } }
    }
    const rawId = putGosalaMatch[1]
    const decodedId = decodeURIComponent(rawId)
    if (body.items !== undefined && (!Array.isArray(body.items) || body.items.length > 100 ||
        body.items.some((item: any) => !item || typeof item.id !== "string" || !item.id.trim() ||
          typeof item.name !== "string" || !item.name.trim() || !Number.isInteger(item.price) || item.price < 0 ||
          !Number.isInteger(item.maxQty) || item.maxQty < 1 || item.maxQty > 100 || typeof item.inStock !== "boolean") ||
        new Set(body.items.map((item: any) => item.id)).size !== body.items.length)) {
      return { status: 400, body: { error: "Each offering needs a unique ID, name, price, stock setting and quantity limit" } }
    }
    if (authUser.role !== "super_admin") {
      for (const key of ["commissionType", "commissionValue", "customCommissionPct", "customCommissionFlat",
        "managerSharePct", "partnershipTier", "taxTreatment", "customTaxPct", "partnershipNotes",
        "baseCowPrice", "baseBullPrice", "baseCalfPrice", "baseBuffaloPrice", "basePairPrice", "discountPct"]) {
        delete body[key]
      }
    }
    if (authUser.role === "manager") {
      for (const key of ["managerId", "managerName", "actAsManagerMyself", "isActingManager", "newManager"]) {
        delete body[key]
      }
    }
    if (body.newManager?.name && String(body.newManager.password || "").trim().length < 8) {
      return { status: 400, body: { error: "A new manager needs an initial password of at least 8 characters" } }
    }
    try {
      let existing = await prisma.gosala.findFirst({
        where: {
          OR: [{ id: rawId }, { id: decodedId }, { name: { equals: decodedId, mode: "insensitive" } }],
        },
      })
      if (!existing && body?.name && authUser.role === "super_admin") {
        existing = await prisma.gosala.create({
          data: {
            name: String(body.name).trim(),
            region: String(body.region || "Cyberabad / Gachibowli").trim(),
            address: String(body.address || "Heritage Corridor").trim(),
            contactPhone: body.contactPhone || "+91 98000 00000",
            contactEmail: body.email || body.contactEmail || "trust@gomaa.in",
            isActive: true,
          },
        })
      }
      if (!existing) {
        return { status: 404, body: { error: "Gaushala not found" } }
      }

      const currentMeta = (existing.metadata && typeof existing.metadata === "object")
        ? sanitizeGosalaMeta(existing.metadata) as any
        : getGosalaMeta(existing.id, existing.name)

      if (authUser.role === "admin") {
        const allowedIds = new Set(authUser.gosalaIds || [])
        const allowedNames = new Set((authUser.gosalaNames || []).map((n) => n.trim().toLowerCase()))
        const userEmail = (authUser.email || "").trim().toLowerCase()
        const userId = (authUser.userId || "").trim().toLowerCase()
        const existingName = (existing.name || "").trim().toLowerCase()
        const existingAdminEmail = (existing.adminEmail || "").trim().toLowerCase()
        const existingAdminId = (existing.adminId || "").trim().toLowerCase()

        const isOwner = existingAdminId ? existingAdminId === userId
          : existingAdminEmail ? existingAdminEmail === userEmail
          : allowedIds.has(existing.id) || allowedNames.has(existingName)

        if (!isOwner) {
          return { status: 403, body: { ok: false, error: "Cross-tenant violation: Gaushala outside your operational portfolio" } }
        }
      }

      if (authUser.role === "manager") {
        const allowedIds = new Set(authUser.gosalaIds || [])
        const allowedNames = new Set((authUser.gosalaNames || []).map((n) => n.trim().toLowerCase()))
        const existingName = (existing.name || "").trim().toLowerCase()
        const userId = (authUser.userId || "").trim().toLowerCase()
        const userEmail = (authUser.email || "").trim().toLowerCase()

        const hasDbAssignment = Boolean(await prisma.gosalaManagerAssignment.findFirst({
          where: {
            gosalaId: existing.id,
            userId: authUser.userId,
          },
        }))

        const isAssigned =
          allowedIds.has(existing.id) ||
          allowedNames.has(existingName) ||
          hasDbAssignment ||
          Boolean(
            (currentMeta.managerId && (currentMeta.managerId.toLowerCase() === userId || currentMeta.managerId.toLowerCase() === `mgr-${userId.slice(0, 4)}`)) ||
            (currentMeta.managerName && authUser.name && currentMeta.managerName.toLowerCase().trim() === authUser.name.toLowerCase().trim())
          )

        if (!isAssigned) {
          return { status: 403, body: { ok: false, error: "Gaushala outside your custodian assignment" } }
        }
      }

      const commissionType = body.commissionType === undefined
        ? existing.commissionType
        : String(body.commissionType).toLowerCase()
      const fixedCommission = isFixedCommission(commissionType)
      const commissionInput = body.commissionValue ?? body.customCommissionPct ?? body.customCommissionFlat
      const parsedCommValue = commissionInput === undefined ? undefined : Number(commissionInput)
      if (parsedCommValue !== undefined && (!Number.isFinite(parsedCommValue) || parsedCommValue < 0 ||
          (fixedCommission ? !Number.isSafeInteger(parsedCommValue) || parsedCommValue > 2147483647 : parsedCommValue > 100))) {
        return { status: 400, body: { error: fixedCommission
          ? "Enter a nonnegative whole-rupee commission"
          : "Commission percentage must be between 0% and 100%" } }
      }
      if (body.commissionType !== undefined && !["percentage", "fixed", "fixed_per_booking", "hybrid"].includes(commissionType!)) {
        return { status: 400, body: { error: "Invalid commission type" } }
      }
      if (parsedCommValue !== undefined || body.commissionType !== undefined) {
        const policy = await getManagerBpFor(existing.id)
        try {
          await validateManagerBp(policy.managerBp, {
            commissionType: fixedCommission ? "fixed" : "percentage",
            commissionValue: parsedCommValue ?? existing.commissionValue,
          })
        } catch (err: any) {
          if (err instanceof LedgerError) return { status: 400, body: { error: err.message } }
          throw err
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
      } = body

      const finalLat = latitude !== undefined ? Number(latitude) : lat !== undefined ? Number(lat) : undefined
      const finalLng = longitude !== undefined ? Number(longitude) : lng !== undefined ? Number(lng) : undefined

      const isSuper = authUser?.role === "super_admin"

      let effectiveAdminName = existing.adminName || currentMeta.governingAdminName || "Operations Admin"
      let effectiveAdminEmail = existing.adminEmail || currentMeta.governingAdminEmail || ""
      let effectiveAdminRole = currentMeta.governingAdminRole || "admin"
      let effectiveAdminId = existing.adminId || currentMeta.adminId || ""

      if (isSuper) {
        // Super Admin can reassign governing Operational Admin
        const reqAdminId = body.adminId || restMeta.adminId
        const reqAdminEmail = body.adminEmail || restMeta.adminEmail || body.governingAdminEmail || restMeta.governingAdminEmail
        const reqAdminName = body.adminName || restMeta.adminName || body.governingAdminName || restMeta.governingAdminName

        if (reqAdminId === "USER-SA-001" || reqAdminId === "USER-SA-SUPERADMIN" || reqAdminEmail === "superadmin@gomaa.in") {
          effectiveAdminId = authUser.userId
          effectiveAdminEmail = authUser.email
          effectiveAdminName = authUser.name
          effectiveAdminRole = "super_admin"
        } else if (reqAdminId || reqAdminEmail) {
          const targetUser = await prisma.user.findFirst({
            where: {
              OR: [
                ...(reqAdminId ? [{ id: reqAdminId }] : []),
                ...(reqAdminEmail ? [{ email: reqAdminEmail }] : []),
              ],
            },
          })
          if (targetUser) {
            effectiveAdminId = targetUser.id
            effectiveAdminEmail = targetUser.email
            effectiveAdminName = targetUser.name
            effectiveAdminRole = targetUser.role === "SUPER_ADMIN" ? "super_admin" : "admin"
          } else {
            if (reqAdminId) effectiveAdminId = reqAdminId
            if (reqAdminEmail) effectiveAdminEmail = reqAdminEmail
            if (reqAdminName) effectiveAdminName = reqAdminName
          }
        }
      }

      const metaPatch: any = {
        ...currentMeta,
        ...sanitizeGosalaMeta(restMeta),
        ...(finalLat !== undefined ? { lat: finalLat } : {}),
        ...(finalLng !== undefined ? { lng: finalLng } : {}),
        governingAdminName: effectiveAdminName,
        governingAdminEmail: effectiveAdminEmail,
        governingAdminRole: effectiveAdminRole,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        adminId: effectiveAdminId,
      }

      const callerAdminName = authUser?.name || "Admin"
      const callerAdminId = authUser?.userId || "USER-SA-001"
      const isActing = body.actAsManagerMyself !== undefined
        ? Boolean(body.actAsManagerMyself)
        : (body.isActingManager !== undefined ? Boolean(body.isActingManager) : undefined)

      if (isActing === true) {
        metaPatch.isActingManager = true
        metaPatch.managerName = `${callerAdminName} (Acting Manager)`
        metaPatch.managerId = callerAdminId
        metaPatch.caretaker = `${callerAdminName} (Acting Custodian)`
        try {
          await prisma.gosalaManagerAssignment.deleteMany({ where: { gosalaId: existing.id } })
        } catch {}
      } else if (isActing === false && restMeta.managerName) {
        metaPatch.isActingManager = false
      }

      // Link manager in database if provided and not acting as manager
      if (isActing !== true) {
        try {
          let mgrUser: any = null
          if (body.newManager && body.newManager.name) {
            const nm = body.newManager
            const mgrEmail = nm.email?.trim() || `${nm.name.toLowerCase().replace(/[^a-z0-9]/g, ".")}@gomaa.in`
            mgrUser = await prisma.user.findFirst({ where: { email: mgrEmail } })
            if (!mgrUser) {
              const rawPw = String(nm.password).trim()
              mgrUser = await prisma.user.create({
                data: {
                  name: nm.name.trim(),
                  phone: nm.phone?.trim() || "+91 98200 00000",
                  email: mgrEmail,
                  role: "GOSALA_MANAGER",
                  password: hashPassword(rawPw),
                  isActive: true,
                },
              })
              await getOrCreateWallet(mgrUser.id)
            }
          }

          if (!mgrUser && authUser.role !== "manager" && (restMeta.managerId || restMeta.managerName || restMeta.caretaker)) {
            const mgrKey = restMeta.managerId || restMeta.managerName || restMeta.caretaker
            const cleanMgrKey = typeof mgrKey === "string" && mgrKey.startsWith("MGR-") ? mgrKey.replace(/^MGR-/, "") : mgrKey
            mgrUser = await prisma.user.findFirst({
              where: {
                OR: [
                  { id: mgrKey },
                  { id: cleanMgrKey },
                  { id: { startsWith: cleanMgrKey } },
                  { name: { equals: restMeta.managerName || restMeta.caretaker, mode: "insensitive" } },
                  { email: mgrKey },
                ],
              },
            })
          }
          if (mgrUser) {
            metaPatch.managerId = mgrUser.id
            metaPatch.managerName = mgrUser.name
            if (!metaPatch.caretaker || metaPatch.caretaker.includes("Acting")) {
              metaPatch.caretaker = mgrUser.name
            }
            if (body.exclusiveManager && isSuper) {
              await prisma.gosalaManagerAssignment.deleteMany({
                where: {
                  userId: mgrUser.id,
                  NOT: { gosalaId: existing.id },
                },
              })
            }
            await prisma.gosalaManagerAssignment.deleteMany({
              where: {
                gosalaId: existing.id,
                NOT: { userId: mgrUser.id },
              },
            })
            await prisma.gosalaManagerAssignment.upsert({
              where: {
                userId_gosalaId: {
                  userId: mgrUser.id,
                  gosalaId: existing.id
                },
              },
              create: {
                userId: mgrUser.id,
                gosalaId: existing.id,
                region: region ? region.trim() : existing.region,
                status: "Active",
              },
              update: {
                status: "Active",
              },
            })
          }
        } catch (e) {
          console.warn("Could not sync manager assignment in PUT gosalas:", e)
        }
      }

      const updated = await runLedgerTx(async (tx) => {
        const row = await tx.gosala.update({
          where: { id: existing.id },
          data: {
            name: name ? name.trim() : undefined,
            region: region ? region.trim() : undefined,
            address: address ? address.trim() : undefined,
            contactPhone: contactPhone || undefined,
            contactEmail: email || contactEmail || undefined,
            latitude: finalLat,
            longitude: finalLng,
            // Persist Sanctuary Category Base Rates to dedicated PostgreSQL columns
            baseCowPrice: body.baseCowPrice !== undefined ? Number(body.baseCowPrice) : undefined,
            baseBullPrice: body.baseBullPrice !== undefined ? Number(body.baseBullPrice) : undefined,
            baseCalfPrice: body.baseCalfPrice !== undefined ? Number(body.baseCalfPrice) : undefined,
            baseBuffaloPrice: body.baseBuffaloPrice !== undefined ? Number(body.baseBuffaloPrice) : undefined,
            basePairPrice: body.basePairPrice !== undefined ? Number(body.basePairPrice) : undefined,
            // Persist Sanctuary Economics, Commission & Tax Settings
            partnershipTier: body.partnershipTier !== undefined ? String(body.partnershipTier) : undefined,
            commissionType: body.commissionType !== undefined ? fixedCommission ? "FIXED_PER_BOOKING" : "PERCENTAGE" : undefined,
            commissionValue: parsedCommValue,
            taxTreatment: body.taxTreatment !== undefined ? String(body.taxTreatment) : undefined,
            customTaxPct: body.customTaxPct !== undefined ? Number(body.customTaxPct) : undefined,
            bufferMinutes: body.bufferMinutes !== undefined ? Number(body.bufferMinutes) : undefined,
            partnershipNotes: body.partnershipNotes !== undefined ? String(body.partnershipNotes) : undefined,
            metadata: metaPatch, // ATOMICALLY PERSIST TO POSTGRESQL!
            adminId: effectiveAdminId,
            adminEmail: effectiveAdminEmail,
            adminName: effectiveAdminName,
          },
        })

        const categoryRates = [
          ["COW", body.baseCowPrice], ["CALF", body.baseCalfPrice], ["BULL", body.baseBullPrice],
          ["BUFFALO", body.baseBuffaloPrice], ["COW_AND_CALF", body.basePairPrice],
        ] as const
        for (const [type, value] of categoryRates) {
          if (value !== undefined) {
            const price = Number(value)
            if (!Number.isInteger(price) || price < 1) throw new LedgerError("Animal prices must be positive whole rupees", "INVALID")
            await tx.animal.updateMany({ where: { gosalaId: row.id, type }, data: { price } })
          }
        }
        if (row.name !== existing.name) {
          await tx.booking.updateMany({
            where: { gosalaId: row.id, status: { notIn: ["COMPLETED", "CANCELLED", "REJECTED"] } },
            data: { gosalaName: row.name },
          })
        }
        return row
      })

      const mergedUpdated = {
        ...updated,
        ...metaPatch,
        id: updated.id,
        name: updated.name,
        region: updated.region,
        address: updated.address,
        contactPhone: updated.contactPhone,
        contactEmail: updated.contactEmail,
        lat: updated.latitude !== null && updated.latitude !== undefined ? Number(updated.latitude) : metaPatch.lat,
        lng: updated.longitude !== null && updated.longitude !== undefined ? Number(updated.longitude) : metaPatch.lng,
        latitude: updated.latitude,
        longitude: updated.longitude,
        commissionType: fixedCommission ? "fixed" : "percentage",
        customCommissionPct: fixedCommission ? undefined : updated.commissionValue ?? undefined,
        customCommissionFlat: fixedCommission ? updated.commissionValue ?? 400 : undefined,
        commissionValue: parsedCommValue !== undefined ? parsedCommValue : (updated.commissionValue !== null ? Number(updated.commissionValue) : undefined),
        items: Array.isArray(metaPatch.items) ? metaPatch.items : undefined,
      }

      return { status: 200, body: { ok: true, gosala: mergedUpdated } }
    } catch (err: any) {
      if (err instanceof LedgerError) return { status: 400, body: { error: err.message } }
      if (err?.code === "P2002") return { status: 409, body: { error: "That Gaushala name is already registered" } }
      return { status: 503, body: { error: "Failed to update Gaushala" } }
    }
  }

  // PATCH /api/gosalas/:id/admin - Super Admin dedicated Gaushala assignment to Operational Admin
  const patchGosalaAdminMatch = pathname.match(/^\/api\/gosalas\/([^/]+)\/admin$/)
  if ((method === "PATCH" || method === "POST") && patchGosalaAdminMatch) {
    if (!authUser || authUser.role !== "super_admin") {
      return {
        status: 403,
        body: { ok: false, error: "Only Super Admin can reassign a Gaushala's governing Operational Admin" },
      }
    }
    const rawId = patchGosalaAdminMatch[1]
    const decodedId = decodeURIComponent(rawId)
    try {
      const existing = await prisma.gosala.findFirst({
        where: {
          OR: [
            { id: rawId },
            { id: decodedId },
            { name: decodedId },
            { name: { equals: decodedId, mode: "insensitive" } },
          ],
        },
      })
      if (!existing) {
        return { status: 404, body: { ok: false, error: "Gaushala not found" } }
      }

      const { adminId, adminEmail, adminName } = body
      if (!adminId && !adminEmail) {
        return { status: 400, body: { ok: false, error: "Target adminId or adminEmail is required" } }
      }

      let newAdminId = adminId
      let newAdminEmail = adminEmail
      let newAdminName = adminName
      let newAdminRole = "admin"

      if (adminId === "USER-SA-001" || adminId === "USER-SA-SUPERADMIN" || adminEmail === "superadmin@gomaa.in") {
        newAdminId = "USER-SA-001"
        newAdminEmail = "superadmin@gomaa.in"
        newAdminName = "Super Admin"
        newAdminRole = "super_admin"
      } else {
        const targetUser = await prisma.user.findFirst({
          where: {
            OR: [
              ...(adminId ? [{ id: adminId }] : []),
              ...(adminEmail ? [{ email: adminEmail }] : []),
            ],
          },
        })
        if (targetUser) {
          newAdminId = targetUser.id
          newAdminEmail = targetUser.email
          newAdminName = targetUser.name
          newAdminRole = targetUser.role === "SUPER_ADMIN" ? "super_admin" : "admin"
        }
      }

      const currentMeta = (existing.metadata && typeof existing.metadata === "object")
        ? { ...(existing.metadata as any) }
        : getGosalaMeta(existing.id, existing.name)

      const metaPatch = {
        ...currentMeta,
        adminId: newAdminId,
        adminEmail: newAdminEmail,
        adminName: newAdminName,
        governingAdminEmail: newAdminEmail,
        governingAdminName: newAdminName,
        governingAdminRole: newAdminRole,
      }

      const updated = await prisma.gosala.update({
        where: { id: existing.id },
        data: {
          adminId: newAdminId,
          adminEmail: newAdminEmail,
          adminName: newAdminName,
          metadata: metaPatch,
        },
      })

      saveGosalaMeta(updated.id, updated.name, metaPatch)

      return {
        status: 200,
        body: {
          ok: true,
          gosala: { ...updated, ...metaPatch },
          message: `Gaushala '${existing.name}' successfully assigned to Operational Admin '${newAdminName || newAdminEmail}'`,
        },
      }
    } catch (err: any) {
      console.error("[PATCH /api/gosalas/:id/admin] Error:", err?.message)
      return { status: 500, body: { ok: false, error: err?.message || "Failed to reassign Gaushala" } }
    }
  }

  // DELETE /api/gosalas/:id
  if (method === "DELETE" && putGosalaMatch) {
    if (!authUser || authUser.role !== "super_admin") {
      return { status: 403, body: { ok: false, error: "Only Super Admin Captain can decommission a Gaushala sanctuary" } }
    }
    const id = putGosalaMatch[1]
    try {
      const existing = await prisma.gosala.findFirst({
        where: { OR: [{ id }, { name: decodeURIComponent(id) }] },
      })
      if (!existing) {
        return { status: 404, body: { error: "Gaushala not found" } }
      }

      await prisma.gosala.delete({
        where: { id: existing.id },
      })
      deleteGosalaMeta(existing.id, existing.name)
      return { status: 200, body: { ok: true, deleted: existing.id } }
    } catch (err: any) {
      if (err?.code === "P2003") {
        return { status: 409, body: { error: "Gaushala has booking history and cannot be deleted" } }
      }
      return { status: 500, body: { error: "Failed to delete Gaushala" } }
    }
  }

  // Herd directory and welfare records
  const herdMatch = pathname.match(/^\/api\/animals(?:\/([^/]+)(?:\/(status|verify))?)?$/)
  if (herdMatch) {
    const [, rawKey, operation] = herdMatch
    const staff = authUser && ["super_admin", "admin", "manager"].includes(authUser.role)
    if (method !== "GET" && !staff) return { status: 403, body: { error: "Herd changes require a staff account" } }
    const portfolio = staff && authUser.role !== "super_admin" ? await gosalasFor(authUser) : null
    const scope = portfolio ? { gosalaId: { in: portfolio.map((g) => g.id) } } : {}

    try {
      if (method === "GET" && !rawKey) {
        const shelter = query.get("gosala") || query.get("shelter")
        const rows = await prisma.animal.findMany({
          where: {
            ...scope,
            gosala: {
              isActive: true,
              ...(shelter && shelter.toLowerCase() !== "all"
                ? { OR: [{ id: shelter }, { name: { equals: shelter, mode: "insensitive" } }] } : {}),
            },
            ...(!staff ? { isActive: true } : {}),
          },
          include: { gosala: true },
          orderBy: { createdAt: "asc" },
        })
        const animals = rows.filter((row) => !metadataObject(row.metadata).removedAt).map(serializeAnimal)
        return { status: 200, body: { ok: true, animals } }
      }

      const raw = body.animal && typeof body.animal === "object" ? body.animal : body
      const details = animalMetadata(raw)
      for (const [key, min, max] of [["maxDailyTrips", 1, 24], ["cooldownMinutes", 0, 1440], ["maxRadiusKm", 1, 500]] as const) {
        if (details[key] !== undefined && (!Number.isInteger(details[key]) || Number(details[key]) < min || Number(details[key]) > max)) {
          return { status: 400, body: { error: `Enter a valid ${key}` } }
        }
      }

      if (method === "POST" && !rawKey) {
        const name = typeof raw.name === "string" ? raw.name.trim() : ""
        const type = animalType(raw.type ?? "Cow")
        if (!name || !type || (raw.price !== undefined && (!Number.isInteger(raw.price) || raw.price < 1))) {
          return { status: 400, body: { error: "A name, supported animal type and valid price are required" } }
        }
        const gosalaKey = String(raw.gosalaId || raw.gosala || "").trim()
        const gosala = await prisma.gosala.findFirst({
          where: { isActive: true, OR: [{ id: gosalaKey }, { name: { equals: gosalaKey, mode: "insensitive" } }] },
          select: { id: true },
        })
        if (!gosala) return { status: 404, body: { error: "Choose an existing Gaushala" } }
        if (portfolio && !portfolio.some((g) => g.id === gosala.id)) {
          return { status: 403, body: { error: "Gaushala is outside your portfolio" } }
        }
        const isActive = authUser?.role === "super_admin"
        const registered = await prisma.animal.create({
          data: {
            gosalaId: gosala.id, name, type, isActive,
            breed: typeof raw.breed === "string" ? raw.breed : undefined,
            ageYears: Number.isInteger(raw.ageYears) && raw.ageYears >= 0 ? raw.ageYears : undefined,
            price: raw.price,
            healthStatus: isActive ? "HEALTHY" : "RESTING",
            metadata: {
              ...details,
              status: isActive ? "Available" : "Under Audit",
              approvalStatus: isActive ? "APPROVED" : "PENDING_SUPER_ADMIN",
              submittedByRole: authUser?.role,
              submittedByName: authUser?.name,
            } as any,
          },
          include: { gosala: true },
        })
        const animal = serializeAnimal(registered)
        wsHub.broadcastToChannel("channel:animals", "ANIMAL_REGISTERED", { animalId: animal.id })
        return { status: 201, body: { ok: true, animal } }
      }

      if (!rawKey || method === "GET") return { status: 404, body: { error: "Herd endpoint not found" } }
      const { animal: existing, ambiguous } = await findAnimal(decodeURIComponent(rawKey), scope)
      if (ambiguous) return { status: 409, body: { error: "Multiple animals share that name. Select a Gaushala or use the animal ID." } }
      if (!existing || metadataObject(existing.metadata).removedAt) return { status: 404, body: { error: "Animal not found in your portfolio" } }
      const current = metadataObject(existing.metadata)
      const patch: any = {}
      if (method === "POST" && operation === "verify") {
        if (authUser?.role !== "super_admin") return { status: 403, body: { error: "Only Super Admin can verify animals" } }
        if (typeof body.approved !== "boolean") return { status: 400, body: { error: "Choose whether to approve the animal" } }
        patch.isActive = body.approved
        patch.healthStatus = body.approved ? "HEALTHY" : "RESTING"
        patch.metadata = {
          ...current,
          status: body.approved ? "Available" : "Under Audit",
          approvalStatus: body.approved ? "APPROVED" : "REJECTED",
          approvedBy: body.approved ? authUser.name : null,
          approvedAt: body.approved ? new Date().toISOString() : null,
          rejectionReason: body.approved ? null : String(body.reason || "Verification declined"),
        }
      } else if (method === "POST" && operation === "status") {
        const status = body.status
        if (!["Available", "In Transit", "In Seva", "Resting Buffer", "Vet Care", "Heat Hold", "Recovering", "Under Audit"].includes(status)) {
          return { status: 400, body: { error: "Choose a valid animal status" } }
        }
        if (!existing.isActive) return { status: 409, body: { error: "The animal must be approved before changing its operational status" } }
        patch.healthStatus = status === "Vet Care" || status === "Recovering" ? "MEDICAL_ATTENTION"
          : ["Resting Buffer", "Heat Hold", "Under Audit"].includes(status) ? "RESTING" : "HEALTHY"
        patch.metadata = { ...current, ...details, status, ...(typeof body.reason === "string" ? { healthNotes: body.reason } : {}) }
      } else if (method === "PUT" && !operation) {
        if (raw.price !== undefined && raw.price !== existing.price && authUser?.role !== "super_admin") {
          return { status: 403, body: { error: "Only Super Admin can change animal prices" } }
        }
        if (raw.price !== undefined && (!Number.isInteger(raw.price) || raw.price <= 0)) {
          return { status: 400, body: { error: "Enter a valid whole-rupee price" } }
        }
        if (raw.name !== undefined && (typeof raw.name !== "string" || !raw.name.trim())) {
          return { status: 400, body: { error: "Enter an animal name" } }
        }
        patch.name = raw.name?.trim()
        if (raw.type !== undefined && !animalType(raw.type)) {
          return { status: 400, body: { error: "Choose a valid animal type" } }
        }
        patch.type = raw.type === undefined ? undefined : animalType(raw.type)
        patch.breed = typeof raw.breed === "string" ? raw.breed : undefined
        patch.ageYears = Number.isInteger(raw.ageYears) && raw.ageYears >= 0 ? raw.ageYears : undefined
        patch.price = raw.price
        patch.metadata = { ...current, ...details }
      } else if (method === "DELETE" && !operation) {
        patch.isActive = false
        patch.healthStatus = "INACTIVE"
        patch.metadata = { ...current, removedAt: new Date().toISOString() }
      } else {
        return { status: 404, body: { error: "Herd endpoint not found" } }
      }

      const updated = await prisma.animal.update({
        where: { id: existing.id, updatedAt: existing.updatedAt },
        data: patch,
        include: { gosala: true },
      })
      const animal = serializeAnimal(updated)
      if (method === "DELETE") {
        wsHub.broadcastToChannel("channel:animals", "ANIMAL_DELETED", { id: animal.id, name: animal.name })
        return { status: 200, body: { ok: true, deleted: animal.id } }
      }
      wsHub.broadcastToChannel("channel:animals", "ANIMAL_UPDATED", { animalId: animal.id })
      return { status: 200, body: { ok: true, success: true, animal } }
    } catch (err: any) {
      if (err?.code === "P2002") return { status: 409, body: { error: "That Gaushala already has an animal with this name" } }
      if (err?.code === "P2025") return { status: 409, body: { error: "The animal has changed. Refresh and try again." } }
      console.error("[herd] Failed to load or save animal", err)
      return { status: 503, body: { error: "The herd service is unavailable" } }
    }
  }

  const vetMatch = pathname.match(/^\/api\/vets(?:\/([^/]+))?$/)
  if (vetMatch) {
    const id = vetMatch[1]
    const staff = authUser && ["super_admin", "admin", "manager"].includes(authUser.role)
    if (method !== "GET" && !staff) return { status: 403, body: { error: "Veterinary roster changes require a staff account" } }
    const portfolio = staff && authUser.role !== "super_admin" ? await gosalasFor(authUser) : null
    const include = { gosala: { select: { id: true, name: true, region: true } } }

    try {
      if (method === "GET" && !id) {
        const key = query.get("gosala") || query.get("gosalaId") || query.get("gosalaName")
        const vets = await prisma.empanelledVet.findMany({
          where: { AND: [
            ...(portfolio ? [{ OR: [
              { gosalaId: { in: portfolio.map((g) => g.id) } },
              { gosalaId: null, assignedGosalas: { hasSome: portfolio.map((g) => g.name) } },
            ] }] : []),
            ...(key ? [{ OR: [
              { gosalaId: key }, { gosala: { name: key } }, { assignedGosalas: { has: key } },
            ] }] : []),
          ] },
          include,
          orderBy: { createdAt: "asc" },
        })
        return { status: 200, body: { ok: true, vets } }
      }
      const existing = id ? await prisma.empanelledVet.findUnique({ where: { id } }) : null
      if (id && !existing) return { status: 404, body: { error: "Veterinarian not found" } }
      if (existing && portfolio) {
        const inPortfolio = existing.gosalaId
          ? portfolio.some((g) => g.id === existing.gosalaId)
          : existing.assignedGosalas.length > 0 && existing.assignedGosalas.every((name) => portfolio.some((g) => g.name === name))
        if (!inPortfolio) return { status: 403, body: { error: "Veterinarian is outside your Gaushala portfolio" } }
      }
      if (method === "DELETE" && existing) {
        await prisma.empanelledVet.delete({ where: { id: existing.id } })
        return { status: 200, body: { ok: true, deleted: existing.id } }
      }
      if (!(method === "PUT" && existing) && !(method === "POST" && !id)) {
        return { status: 404, body: { error: "Veterinary roster endpoint not found" } }
      }

      const raw = body.vet || body
      const textFields = ["name", "qualification", "regNo", "clinic", "phone", "address", "specialization"] as const
      const fields = Object.fromEntries(textFields.map((field) => [field, typeof raw[field] === "string" ? raw[field].trim() : existing?.[field] ?? ""])) as Record<typeof textFields[number], string>
      if (!fields.name || !fields.regNo) return { status: 400, body: { error: "Veterinarian name and registration number are required" } }
      const named: string[] | undefined = Array.isArray(raw.assignedGosalas)
        ? raw.assignedGosalas.filter((name: unknown): name is string => typeof name === "string")
        : undefined
      const key = raw.gosalaId ?? raw.gosalaName ?? (named?.length === 1 && named[0] !== "All Gaushalas" ? named[0] : undefined)
      const target = key ? await prisma.gosala.findFirst({
        where: { isActive: true, OR: [{ id: String(key) }, { name: { equals: String(key), mode: "insensitive" } }] },
      }) : null
      if (key && !target) return { status: 400, body: { error: "Choose an existing Gaushala" } }
      const assigned = target || (!existing && portfolio?.length === 1 ? portfolio[0] : null)
      if (portfolio && ((assigned && !portfolio.some((g) => g.id === assigned.id)) ||
          (named && named.some((name) => !portfolio.some((g) => g.name === name))) || (!existing && !assigned && !named?.length))) {
        return { status: 403, body: { error: "Choose Gaushalas in your portfolio" } }
      }
      const data = {
        ...fields,
        emergency24x7: typeof raw.emergency24x7 === "boolean" ? raw.emergency24x7 : existing?.emergency24x7 ?? true,
        gosalaId: assigned?.id ?? (named ? null : existing?.gosalaId ?? null),
        assignedGosalas: named ?? (assigned ? [assigned.name] : existing?.assignedGosalas ?? []),
      }
      const vet = existing
        ? await prisma.empanelledVet.update({ where: { id: existing.id, updatedAt: existing.updatedAt }, data, include })
        : await prisma.empanelledVet.create({ data, include })
      wsHub.broadcastToChannel("channel:animals", "VET_UPDATED", { vetId: vet.id })
      return { status: existing ? 200 : 201, body: { ok: true, vet } }
    } catch (err: any) {
      if (err?.code === "P2002") return { status: 409, body: { error: "This veterinary registration number is already in use" } }
      if (err?.code === "P2025") return { status: 409, body: { error: "The veterinary record has changed. Refresh and try again." } }
      console.error("[vets]", err)
      return { status: 503, body: { error: "The veterinary roster is unavailable" } }
    }
  }

  if (method === "GET" && pathname === "/api/slots/blocks") {
    const denied = requireRole("super_admin", "admin", "manager")
    if (denied) return denied
    const portfolio = authUser?.role === "super_admin" ? null : await gosalasFor(authUser!)
    const blocks = await prisma.animalScheduleBlock.findMany({
      where: portfolio ? { animal: { gosalaId: { in: portfolio.map((g) => g.id) } } } : {},
      select: { animalName: true, animalId: true, date: true, timeSlot: true },
    })
    return { status: 200, body: { blocks } }
  }

  if (method === "POST" && pathname === "/api/slots/toggle-block") {
    const denied = requireRole("super_admin", "admin", "manager")
    if (denied) return denied
    const { animal, date, time, reason, blocked } = body
    if (typeof animal !== "string" || typeof date !== "string" || !date.trim() || !validSlotTime(time, 1)) {
      return { status: 400, body: { error: "Animal, date and time are required" } }
    }
    const portfolio = authUser?.role === "super_admin" ? null : await gosalasFor(authUser!)
    const scope = portfolio ? { gosalaId: { in: portfolio.map((g) => g.id) } } : {}
    const { animal: record, ambiguous } = await findAnimal(animal, { ...scope, isActive: true })
    if (!record) return { status: ambiguous ? 409 : 404, body: { error: ambiguous ? "Choose an animal by ID" : "Animal not found in your portfolio" } }

    const next = await runLedgerTx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM animals WHERE id = ${record.id} FOR UPDATE`
      const start = toMinutes(time)
      const timeSlot = `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`
      const where = { animalId: record.id, date: { in: expandDateCandidates(date) } }
      const matches = (await tx.animalScheduleBlock.findMany({ where })).filter((row) => toMinutes(row.timeSlot) === start)
      const shouldBlock = typeof blocked === "boolean" ? blocked : !matches.length
      if (!shouldBlock && matches.length) await tx.animalScheduleBlock.deleteMany({ where: { id: { in: matches.map((row) => row.id) } } })
      if (shouldBlock && !matches.length) {
        await tx.animalScheduleBlock.create({ data: {
          animalId: record.id, animalName: record.name, date: normalizeDateStr(date), timeSlot,
          reason: typeof reason === "string" ? reason : "Scheduled welfare block",
          blockedById: authUser!.userId,
        } })
      }
      return shouldBlock
    })
    return { status: 200, body: { ok: true, blocked: next, unblocked: !next } }
  }

  const profileRoleMatch = pathname.match(/^\/api\/profiles(?:\/([^/]+))?$/)
  if (profileRoleMatch && authUser) {
    const role = authUser.role
    if (profileRoleMatch[1] && profileRoleMatch[1] !== role) {
      return { status: 403, body: { error: "You can only access your own profile" } }
    }
    const fields = {
      customer: ["customerData", ["address", "city", "gotra", "preferredCeremony", "aadhaarNumber", "familyMembers"]],
      manager: ["managerData", ["dailySevaCeiling", "restingBufferMin"]],
      driver: ["driverData", ["vehicleNumber", "vehicleType", "licenseNumber"]],
      admin: ["adminData", ["designation", "department"]],
      super_admin: ["adminData", ["designation", "department"]],
    } as const
    const [field, editable] = fields[role]
    const profileFor = (user: { id: string; uniqueId: string | null; name: string; email: string; phone: string; avatar: string | null; metadata: unknown }) => {
      const meta = metadataObject(user.metadata)
      return {
        id: user.id, uniqueId: user.uniqueId, role, name: user.name, email: user.email, phone: user.phone,
        avatar: user.avatar, [field]: meta[field],
      }
    }
    try {
      const user = await prisma.user.findUnique({ where: { id: authUser.userId } })
      if (!user?.isActive) return { status: 404, body: { error: "Your profile is unavailable" } }
      if (method === "GET") {
        const profile = profileFor(user)
        return { status: 200, body: profileRoleMatch[1] ? { profile } : { profiles: { [role]: profile } } }
      }
      if (!profileRoleMatch[1] || !["PUT", "POST"].includes(method)) {
        return { status: 404, body: { error: "Profile endpoint not found" } }
      }
      if (body.bankDetails || body.settlementSchedule) {
        return { status: 400, body: { error: "Use the wallet to manage payout accounts and settlements" } }
      }
      if (body.email && String(body.email).trim().toLowerCase() !== user.email.toLowerCase()) {
        return { status: 400, body: { error: "The sign-in email cannot be changed from this profile" } }
      }
      const meta = metadataObject(user.metadata)
      const incoming = metadataObject(body[field])
      const changes = Object.fromEntries(editable.filter((key) => incoming[key] !== undefined).map((key) => [key, incoming[key]]))
      const updated = await prisma.user.update({
        where: { id: user.id, updatedAt: user.updatedAt },
        data: {
          name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : user.name,
          phone: typeof body.phone === "string" && body.phone.trim() ? body.phone.trim() : user.phone,
          metadata: { ...meta, ...(Object.keys(changes).length ? { [field]: { ...metadataObject(meta[field]), ...changes } } : {}) },
        },
      })
      return { status: 200, body: { success: true, profile: profileFor(updated) } }
    } catch (err: any) {
      if (err?.code === "P2025") return { status: 409, body: { error: "Your profile changed. Reload it and try again." } }
      console.error("[profiles]", err)
      return { status: 503, body: { error: "Profile service is unavailable" } }
    }
  }

  return { status: 404, body: { error: "Endpoint not found" } }
}
