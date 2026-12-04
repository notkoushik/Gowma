import { randomUUID } from "node:crypto"
import { prisma } from "../prisma.ts"
import {
  ensureSystemWallets,
  getSystemWallet,
  getUserWallet,
  LedgerError,
  postEntry,
  postGroup,
  runLedgerTx,
  type EntryInput,
  type Tx,
} from "./ledgerService.ts"
import { messages, notifySuperAdmins } from "./notifyService.ts"

export const BP_TOTAL = 10000
export const DEFAULT_PLATFORM_BP = 1000 // 10%
export const DEFAULT_MANAGER_BP = 3000 // 30%
export const DEFAULT_DELAY_DAYS = 2

const DAY_MS = 24 * 60 * 60 * 1000

export type Shares = {
  grossPaise: bigint
  taxPaise: bigint
  platformPaise: bigint
  adminPaise: bigint
  managerPaise: bigint
  platformBp: number
  adminBp: number
  managerBp: number
}

/**
 * Splits what a customer paid. Tax goes to the tax wallet in full. The rest (pre-tax amount)
 * is split by percentage: manager and admin shares are rounded down and any leftover paisa
 * goes to the platform, so the four parts always add up to the amount paid.
 */
export function computeShares(grossPaise: bigint, taxPaise: bigint, platformBp: number, managerBp: number): Shares {
  if (grossPaise < 0n || taxPaise < 0n || taxPaise > grossPaise) {
    throw new LedgerError("Tax cannot exceed the amount paid", "INVALID")
  }
  const adminBp = BP_TOTAL - platformBp - managerBp
  if (!Number.isInteger(platformBp) || !Number.isInteger(managerBp) ||
      platformBp < 0 || managerBp < 0 || adminBp < 0) {
    throw new LedgerError("Platform and manager percentages cannot add up to more than 100%", "INVALID")
  }
  const net = grossPaise - taxPaise
  const managerPaise = (net * BigInt(managerBp)) / BigInt(BP_TOTAL)
  const adminPaise = (net * BigInt(adminBp)) / BigInt(BP_TOTAL)
  const platformPaise = net - managerPaise - adminPaise
  return { grossPaise, taxPaise, platformPaise, adminPaise, managerPaise, platformBp, adminBp, managerBp }
}

/** Divides an amount equally between recipients. Leftover paisa go to the first recipients. */
export function splitEqually(totalPaise: bigint, recipients: string[]): Map<string, bigint> {
  const out = new Map<string, bigint>()
  if (!recipients.length) return out
  const n = BigInt(recipients.length)
  const base = totalPaise / n
  let extra = totalPaise - base * n
  for (const id of recipients) {
    const add = extra > 0n ? 1n : 0n
    if (extra > 0n) extra -= 1n
    out.set(id, base + add)
  }
  return out
}

// ---------------------------------------------------------------------------
// Settings and policy
// ---------------------------------------------------------------------------

function envDelayDays(): number | null {
  const raw = (process.env.GOMAA_SETTLEMENT_DELAY_DAYS || "").trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 && n <= 30 ? n : null
}

export async function getWalletConfig(db: Tx = prisma) {
  const row = await db.walletConfig.findUnique({ where: { id: 1 } })
  return {
    platformBp: row?.platformBp ?? DEFAULT_PLATFORM_BP,
    // GOMAA_SETTLEMENT_DELAY_DAYS lets a test environment release earnings straight away (0).
    // Leave it unset in production: the wallet setting (2 days by default) is used.
    settlementDelayDays: envDelayDays() ?? row?.settlementDelayDays ?? DEFAULT_DELAY_DAYS,
  }
}

/** Manager share in force for a gaushala: its own approved policy, else the default one. */
export async function getManagerBpFor(gosalaId: string, db: Tx = prisma): Promise<{ managerBp: number; policyKey: string; isDefault: boolean }> {
  const own = await db.splitPolicy.findFirst({
    where: { OR: [{ policyKey: gosalaId }, { gosalaId }] },
  })
  if (own) return { managerBp: own.managerBp, policyKey: own.policyKey, isDefault: false }
  const def = await db.splitPolicy.findUnique({ where: { policyKey: "DEFAULT" } })
  return { managerBp: def?.managerBp ?? DEFAULT_MANAGER_BP, policyKey: "DEFAULT", isDefault: true }
}

export function isFixedCommission(type: string | null | undefined) {
  return type?.toLowerCase() === "fixed_per_booking" || type?.toLowerCase() === "fixed"
}

export function getPlatformBpFor(
  gosala: { commissionType?: string | null; commissionValue?: number | null } | null,
  defaultPlatformBp: number,
) {
  if (isFixedCommission(gosala?.commissionType)) return 0
  const value = gosala?.commissionValue
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.round(value * 100)
    : defaultPlatformBp
}

// ---------------------------------------------------------------------------
// Creating a settlement when a customer pays
// ---------------------------------------------------------------------------

export type PaidBooking = {
  id: string
  gosalaId: string
  gosalaName: string
  customerId: string
  totalAmount: number // whole rupees, tax included
  taxFee: number // whole rupees
  commissionRupees?: number // amount recorded in the signed booking quote
  paymentProvider?: string | null
  paymentCapturedAt?: Date | null
  createdAt?: Date
}

/**
 * Puts the customer's money in escrow and records how it will be shared. Safe to call twice
 * for the same booking. Percentages are frozen here, so later policy changes never touch it.
 */
export async function recordBookingPayment(booking: PaidBooking, transaction?: Tx) {
  const record = async (tx: Tx) => {
    const existing = await tx.bookingSettlement.findUnique({ where: { bookingId: booking.id } })
    if (existing) return { created: false, settlementId: existing.id }

    const cfg = await getWalletConfig(tx)
    const policy = await getManagerBpFor(booking.gosalaId, tx)
    const grossPaise = BigInt(Math.round(booking.totalAmount * 100))
    const taxPaise = BigInt(Math.round(booking.taxFee * 100))
    const net = grossPaise - taxPaise
    if (grossPaise < 0n || taxPaise < 0n || net < 0n) {
      throw new LedgerError("Tax cannot exceed the amount paid", "INVALID")
    }

    // Older bookings without a quote snapshot use the current Gaushala settings on import.
    const gosala = booking.commissionRupees === undefined
      ? await tx.gosala.findUnique({
        where: { id: booking.gosalaId },
        select: { commissionType: true, commissionValue: true },
      })
      : null
    const commissionRupees = booking.commissionRupees ??
      (isFixedCommission(gosala?.commissionType) ? gosala?.commissionValue ?? 400 : undefined)
    let shares: Shares
    if (commissionRupees === undefined) {
      const platformBp = getPlatformBpFor(gosala, cfg.platformBp)
      const managerBp = Math.min(policy.managerBp, BP_TOTAL - platformBp)
      shares = computeShares(grossPaise, taxPaise, platformBp, managerBp)
    } else {
      const commissionPaise = BigInt(Math.round(commissionRupees * 100))
      const platformPaise = commissionPaise < 0n ? 0n : commissionPaise > net ? net : commissionPaise
      const platformBp = net === 0n ? 0 : Number((platformPaise * BigInt(BP_TOTAL) + net / 2n) / net)
      const managerBp = Math.min(policy.managerBp, BP_TOTAL - platformBp)
      const requestedManagerPaise = (net * BigInt(policy.managerBp)) / BigInt(BP_TOTAL)
      const remainingPaise = net - platformPaise
      const managerPaise = requestedManagerPaise > remainingPaise ? remainingPaise : requestedManagerPaise
      shares = {
        grossPaise, taxPaise, platformPaise, managerPaise, platformBp, managerBp,
        adminPaise: net - platformPaise - managerPaise,
        adminBp: BP_TOTAL - platformBp - managerBp,
      }
    }
    const paidAt = booking.paymentCapturedAt ?? booking.createdAt ?? new Date()
    const source = booking.paymentProvider === "WALLET" ? "WALLET" : "RAZORPAY"

    if (grossPaise > 0n) {
      const escrow = await getSystemWallet(tx, "ESCROW")
      await postEntry(tx, {
        walletId: escrow.id,
        type: "CREDIT",
        amountPaise: grossPaise,
        purpose: "ESCROW_IN",
        idempotencyKey: `escrow_in:${booking.id}`,
        bookingId: booking.id,
        referenceId: booking.id,
        description: `Customer payment held in escrow for ${booking.id}`,
        metadata: { source },
      })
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
        eligibleAt: new Date(paidAt.getTime() + cfg.settlementDelayDays * DAY_MS),
      },
    })
    return { created: true, settlementId: row.id }
  }
  return transaction ? record(transaction) : runLedgerTx(record)
}

/** Records escrow for paid bookings that existed before the wallet system. Super Admin triggers it. */
export async function backfillSettlements() {
  const have = await prisma.bookingSettlement.findMany({ select: { bookingId: true } })
  const skip = new Set(have.map((h) => h.bookingId))
  const bookings = await prisma.booking.findMany({
    where: {
      isPaid: true,
      paymentStatus: "CAPTURED",
      status: { notIn: ["REJECTED", "CANCELLED"] },
    },
  })
  let created = 0
  for (const b of bookings) {
    if (skip.has(b.id)) continue
    const res = await recordBookingPayment({
      id: b.id,
      gosalaId: b.gosalaId,
      gosalaName: b.gosalaName,
      customerId: b.customerId,
      totalAmount: b.totalAmount,
      taxFee: b.taxFee,
      commissionRupees: b.commissionSnapshot || b.commissionAmount || (b.commissionPct === 0 ? 0 : undefined),
      paymentProvider: b.paymentProvider,
      paymentCapturedAt: b.paymentCapturedAt,
      createdAt: b.createdAt,
    })
    if (res.created) created++
  }
  return { scanned: bookings.length, created }
}

// ---------------------------------------------------------------------------
// Maturity (T+2), approval, rejection, refund
// ---------------------------------------------------------------------------

/** Moves settlements whose waiting period is over into the Super Admin queue. */
export async function runMaturity(now = new Date()) {
  const due = await prisma.bookingSettlement.findMany({
    where: { status: "HELD", eligibleAt: { lte: now } },
    select: { id: true, bookingId: true, grossPaise: true },
  })
  if (!due.length) return { moved: 0 }
  const bookings = await prisma.booking.findMany({
    where: { id: { in: due.map((d) => d.bookingId) } },
    select: { id: true, status: true },
  })
  const blocked = new Set(bookings.filter((b) => b.status === "REJECTED" || b.status === "CANCELLED").map((b) => b.id))
  const ids = due.filter((d) => !blocked.has(d.bookingId)).map((d) => d.id)
  if (!ids.length) return { moved: 0 }
  const res = await prisma.bookingSettlement.updateMany({
    where: { id: { in: ids }, status: "HELD" },
    data: { status: "READY_FOR_APPROVAL", readyAt: now },
  })
  if (res.count > 0) {
    const total = due.filter((d) => ids.includes(d.id)).reduce((sum, d) => sum + BigInt(d.grossPaise), 0n)
    void notifySuperAdmins(messages.readyForApproval(res.count, total))
  }
  return { moved: res.count }
}

export type Actor = { userId: string; name: string }

async function recipientsFor(tx: Tx, gosalaId: string) {
  let gosala = await tx.gosala.findUnique({ where: { id: gosalaId } })
  if (!gosala) {
    gosala = await tx.gosala.findFirst({
      where: { OR: [{ id: gosalaId }, { name: { equals: gosalaId, mode: "insensitive" } }] },
    })
  }
  if (!gosala) throw new LedgerError("Gaushala for this booking no longer exists", "INVALID")

  const metadata = (gosala.metadata && typeof gosala.metadata === "object" ? gosala.metadata : {}) as {
    adminId?: string
    governingAdminEmail?: string
    managerId?: string
    isActingManager?: boolean
  }
  const adminId = gosala.adminId || metadata.adminId
  const adminEmail = gosala.adminEmail || metadata.governingAdminEmail
  const admin = await tx.user.findFirst({
    where: {
      isActive: true,
      role: { in: ["OPERATIONS_ADMIN", "SUPER_ADMIN"] },
      OR: adminId
        ? [{ id: adminId }, { uniqueId: adminId }]
        : adminEmail ? [{ email: { equals: adminEmail, mode: "insensitive" } }] : [],
    },
    select: { id: true },
  })

  const assignments = await tx.gosalaManagerAssignment.findMany({
    where: { gosalaId: gosala.id, status: "Active", user: { isActive: true, role: "GOSALA_MANAGER" } },
    orderBy: [{ assignedAt: "asc" }, { userId: "asc" }],
    select: { userId: true },
  })
  const managers = assignments.map((assignment) => assignment.userId)
  if (!managers.length && metadata.isActingManager && admin &&
      (!metadata.managerId || metadata.managerId === admin.id)) {
    managers.push(admin.id)
  }

  return { gosala, admins: admin ? [admin.id] : [], managers }
}

/**
 * Releases one settlement: escrow is debited and the tax, platform, admin and manager
 * wallets are credited together in a single transaction. Nothing moves unless all of it does.
 */
export async function approveSettlement(settlementId: string, actor: Actor, note?: string) {
  await ensureSystemWallets()
  return runLedgerTx(async (tx) => {
    const s = await tx.bookingSettlement.findUnique({ where: { id: settlementId } })
    if (!s) throw new LedgerError("Settlement not found", "INVALID")
    if (s.status === "RELEASED") return { id: s.id, replay: true, releaseGroupId: s.releaseGroupId }
    if (s.status !== "READY_FOR_APPROVAL" && s.status !== "HELD") {
      throw new LedgerError(
        `Settlement is ${s.status.toLowerCase().replace(/_/g, " ")} and cannot be approved`,
        "CONFLICT",
      )
    }
    if (s.status === "HELD" && s.eligibleAt > new Date()) {
      throw new LedgerError(`Not ready yet. Eligible from ${s.eligibleAt.toISOString()}`, "CONFLICT")
    }
    const booking = await tx.booking.findUnique({ where: { id: s.bookingId }, select: { status: true } })
    if (booking && (booking.status === "REJECTED" || booking.status === "CANCELLED")) {
      throw new LedgerError(`Booking was ${booking.status.toLowerCase()}. Refund it instead of releasing it.`, "CONFLICT")
    }

    const { gosala, admins, managers } = await recipientsFor(tx, s.gosalaId)
    if (s.adminPaise > 0n && !admins.length) {
      throw new LedgerError("Gaushala has no Operations Admin assigned to receive earnings", "CONFLICT")
    }
    if (s.managerPaise > 0n && !managers.length) {
      throw new LedgerError("Gaushala has no active manager assigned to receive earnings", "CONFLICT")
    }

    // Claim the row first across READY_FOR_APPROVAL or HELD
    const claimed = await tx.bookingSettlement.updateMany({
      where: { id: s.id, status: { in: ["READY_FOR_APPROVAL", "HELD"] } },
      data: { status: "RELEASED" },
    })
    if (claimed.count !== 1) throw new LedgerError("Settlement was already handled by someone else", "CONFLICT")

    const groupId = `rel_${s.id}`
    const escrow = await getSystemWallet(tx, "ESCROW")
    const platform = await getSystemWallet(tx, "PLATFORM")
    const tax = await getSystemWallet(tx, "TAX")
    const base = { groupId, bookingId: s.bookingId, referenceId: s.bookingId }
    const entries: EntryInput[] = s.grossPaise > 0n ? [
      {
        ...base,
        walletId: escrow.id,
        type: "DEBIT",
        amountPaise: s.grossPaise,
        purpose: "ESCROW_OUT",
        idempotencyKey: `${groupId}:escrow`,
        description: `Released from escrow for ${s.bookingId}`,
      },
    ] : []
    if (s.taxPaise > 0n) {
      entries.push({ ...base, walletId: tax.id, type: "CREDIT", amountPaise: s.taxPaise, purpose: "TAX_COLLECTED", idempotencyKey: `${groupId}:tax`, description: `Tax collected on ${s.bookingId}` })
    }
    if (s.platformPaise > 0n) {
      entries.push({ ...base, walletId: platform.id, type: "CREDIT", amountPaise: s.platformPaise, purpose: "PLATFORM_FEE", idempotencyKey: `${groupId}:platform`, description: `Platform commission on ${s.bookingId}` })
    }
    for (const [uid, amt] of splitEqually(s.adminPaise, admins)) {
      if (amt <= 0n) continue
      const w = await getUserWallet(tx, uid)
      entries.push({ ...base, walletId: w.id, type: "CREDIT", amountPaise: amt, purpose: "SETTLEMENT_RELEASE", idempotencyKey: `${groupId}:admin:${uid}`, description: `Admin share (${s.adminBp / 100}%) for ${s.bookingId}`, metadata: { role: "ADMIN", gosala: gosala.name } })
    }
    for (const [uid, amt] of splitEqually(s.managerPaise, managers)) {
      if (amt <= 0n) continue
      const w = await getUserWallet(tx, uid)
      entries.push({ ...base, walletId: w.id, type: "CREDIT", amountPaise: amt, purpose: "SETTLEMENT_RELEASE", idempotencyKey: `${groupId}:manager:${uid}`, description: `Manager share (${s.managerBp / 100}%) for ${s.bookingId}`, metadata: { role: "MANAGER", gosala: gosala.name } })
    }
    await postGroup(tx, entries, { balanced: true })

    await tx.bookingSettlement.update({
      where: { id: s.id },
      data: {
        releaseGroupId: groupId,
        decidedById: actor.userId,
        decidedByName: actor.name,
        decidedAt: new Date(),
        decisionNote: note ?? null,
      },
    })
    return { id: s.id, replay: false, releaseGroupId: groupId }
  })
}

export async function rejectSettlement(settlementId: string, actor: Actor, note: string) {
  if (!note || !note.trim()) throw new LedgerError("A reason is required to reject a settlement", "INVALID")
  const res = await prisma.bookingSettlement.updateMany({
    where: { id: settlementId, status: { in: ["HELD", "READY_FOR_APPROVAL"] } },
    data: { status: "REJECTED", decidedById: actor.userId, decidedByName: actor.name, decidedAt: new Date(), decisionNote: note.trim() },
  })
  if (res.count !== 1) throw new LedgerError("Only held or ready settlements can be rejected", "CONFLICT")
  return { id: settlementId }
}

/** Returns the customer's money from escrow to their wallet. Only before release. */
export async function refundSettlement(settlementId: string, actor: Actor, note: string) {
  if (!note || !note.trim()) throw new LedgerError("A reason is required to refund a booking", "INVALID")
  await ensureSystemWallets()
  return runLedgerTx(async (tx) => {
    const s = await tx.bookingSettlement.findUnique({ where: { id: settlementId } })
    if (!s) throw new LedgerError("Settlement not found", "INVALID")
    if (s.status === "REFUNDED") return { id: s.id, replay: true }
    if (s.status === "RELEASED") {
      throw new LedgerError("This money was already released to wallets. It cannot be refunded from escrow.", "CONFLICT")
    }
    const claimed = await tx.bookingSettlement.updateMany({
      where: { id: s.id, status: { in: ["HELD", "READY_FOR_APPROVAL", "REJECTED"] } },
      data: { status: "REFUNDED", decidedById: actor.userId, decidedByName: actor.name, decidedAt: new Date(), decisionNote: note.trim() },
    })
    if (claimed.count !== 1) throw new LedgerError("Settlement was already handled by someone else", "CONFLICT")

    const groupId = `ref_${s.id}`
    const escrow = await getSystemWallet(tx, "ESCROW")
    const customer = await getUserWallet(tx, s.customerId)
    await postGroup(
      tx,
      [
        { walletId: escrow.id, type: "DEBIT", amountPaise: s.grossPaise, purpose: "ESCROW_OUT", idempotencyKey: `${groupId}:escrow`, groupId, bookingId: s.bookingId, referenceId: s.bookingId, description: `Refund of ${s.bookingId} from escrow` },
        { walletId: customer.id, type: "CREDIT", amountPaise: s.grossPaise, purpose: "BOOKING_REFUND", idempotencyKey: `${groupId}:customer`, groupId, bookingId: s.bookingId, referenceId: s.bookingId, description: `Refund for booking ${s.bookingId}` },
      ],
      { balanced: true },
    )
    return { id: s.id, replay: false }
  })
}

// ---------------------------------------------------------------------------
// Split policy changes (Admin proposes, Super Admin approves)
// ---------------------------------------------------------------------------

export async function validateManagerBp(
  managerBp: number,
  gosala: { commissionType?: string | null; commissionValue?: number | null } | null = null,
  db: Tx = prisma,
) {
  if (!Number.isInteger(managerBp) || managerBp < 0 || managerBp > BP_TOTAL) {
    throw new LedgerError("Manager percentage must be between 0% and 100%", "INVALID")
  }
  const cfg = await getWalletConfig(db)
  const platformBp = getPlatformBpFor(gosala, cfg.platformBp)
  if (platformBp + managerBp > BP_TOTAL) {
    throw new LedgerError(
      `Manager can be at most ${(BP_TOTAL - platformBp) / 100}% because the platform commission is ${platformBp / 100}%`,
      "INVALID",
    )
  }
}

export async function requestSplitChange(args: { actor: Actor; gosalaId: string; managerBp: number; reason?: string }) {
  const gosala = await prisma.gosala.findUnique({ where: { id: args.gosalaId } })
  if (!gosala) throw new LedgerError("Gaushala not found", "INVALID")
  await validateManagerBp(args.managerBp, gosala)
  const pending = await prisma.splitPolicyRequest.findFirst({ where: { policyKey: gosala.id, status: "PENDING" } })
  if (pending) throw new LedgerError("A change for this gaushala is already waiting for Super Admin approval", "CONFLICT")
  const current = await getManagerBpFor(gosala.id)
  if (current.managerBp === args.managerBp) throw new LedgerError("That is already the current manager percentage", "CONFLICT")
  return prisma.splitPolicyRequest.create({
    data: {
      policyKey: gosala.id,
      gosalaId: gosala.id,
      gosalaName: gosala.name,
      currentManagerBp: current.managerBp,
      proposedManagerBp: args.managerBp,
      requestedById: args.actor.userId,
      requestedByName: args.actor.name,
      reason: args.reason?.trim() || null,
    },
  })
}

export async function decideSplitChange(requestId: string, actor: Actor, approve: boolean, note?: string) {
  const req = await prisma.splitPolicyRequest.findUnique({ where: { id: requestId } })
  if (!req) throw new LedgerError("Request not found", "INVALID")
  if (req.status !== "PENDING") throw new LedgerError("This request was already decided", "CONFLICT")
  return prisma.$transaction(async (tx) => {
    if (approve) {
      const gosala = await tx.gosala.findUnique({ where: { id: req.policyKey } })
      if (!gosala) throw new LedgerError("Gaushala not found", "INVALID")
      await validateManagerBp(req.proposedManagerBp, gosala, tx)
    }
    const claimed = await tx.splitPolicyRequest.updateMany({
      where: { id: requestId, status: "PENDING" },
      data: { status: approve ? "APPROVED" : "REJECTED", decidedById: actor.userId, decidedByName: actor.name, decisionNote: note ?? null, decidedAt: new Date() },
    })
    if (claimed.count !== 1) throw new LedgerError("This request was already decided", "CONFLICT")
    if (approve) {
      await tx.splitPolicy.upsert({
        where: { policyKey: req.policyKey },
        update: { managerBp: req.proposedManagerBp, approvedById: actor.userId },
        create: { policyKey: req.policyKey, gosalaId: req.gosalaId, managerBp: req.proposedManagerBp, approvedById: actor.userId },
      })
    }
    return { id: requestId, approved: approve }
  })
}

/** Super Admin sets a policy directly (they are the approver, so no request is needed). */
export async function setSplitPolicyDirect(args: { actor: Actor; policyKey: string; managerBp: number }) {
  const isDefault = args.policyKey === "DEFAULT"
  const gosala = isDefault ? null : await prisma.gosala.findUnique({ where: { id: args.policyKey } })
  if (!isDefault && !gosala) throw new LedgerError("Gaushala not found", "INVALID")
  await validateManagerBp(args.managerBp, gosala)
  return prisma.splitPolicy.upsert({
    where: { policyKey: args.policyKey },
    update: { managerBp: args.managerBp, approvedById: args.actor.userId },
    create: { policyKey: args.policyKey, gosalaId: isDefault ? null : args.policyKey, managerBp: args.managerBp, approvedById: args.actor.userId },
  })
}

/** Platform commission. Refused if it would leave an existing manager share with no room. */
export async function setPlatformBp(platformBp: number, actor: Actor, db: Tx = prisma) {
  if (!Number.isInteger(platformBp) || platformBp < 0 || platformBp > BP_TOTAL) {
    throw new LedgerError("Platform percentage must be between 0% and 100%", "INVALID")
  }
  const policies = await db.splitPolicy.findMany()
  const overrides = await db.gosala.findMany({
    where: { id: { in: policies.map((p) => p.gosalaId ?? p.policyKey) }, OR: [
      { commissionValue: { not: null } }, { commissionType: { in: ["fixed", "FIXED_PER_BOOKING"] } },
    ] },
    select: { id: true },
  })
  const overrideIds = new Set(overrides.map((g) => g.id))
  const worst = Math.max(0, ...policies.filter((p) => !overrideIds.has(p.gosalaId ?? p.policyKey)).map((p) => p.managerBp))
  const defaultBp = policies.find((p) => p.policyKey === "DEFAULT")?.managerBp ?? DEFAULT_MANAGER_BP
  const highest = Math.max(worst, defaultBp)
  if (platformBp + highest > BP_TOTAL) {
    throw new LedgerError(
      `With ${platformBp / 100}% platform commission, a manager share of ${highest / 100}% would leave the admin with a negative share. Lower the manager percentage first.`,
      "CONFLICT",
    )
  }
  return db.walletConfig.upsert({
    where: { id: 1 },
    update: { platformBp, updatedById: actor.userId },
    create: { id: 1, platformBp, updatedById: actor.userId },
  })
}

export const newId = () => randomUUID()

/** Who was credited, and how much, when a settlement was released. Read back from the ledger. */
export async function getReleaseCredits(settlementId: string) {
  const s = await prisma.bookingSettlement.findUnique({ where: { id: settlementId } })
  if (!s) return null
  const rows = await prisma.walletTransaction.findMany({
    where: { groupId: `rel_${settlementId}`, purpose: "SETTLEMENT_RELEASE", type: "CREDIT" },
    include: { wallet: { select: { userId: true } } },
  })
  return {
    bookingId: s.bookingId,
    gosalaName: s.gosalaName,
    credits: rows.filter((r) => r.wallet.userId).map((r) => ({ userId: r.wallet.userId as string, amountPaise: BigInt(r.amountPaise) })),
  }
}
