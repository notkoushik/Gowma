import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from "lucide-react"
import {
  type Booking,
  type GosalaManager,
  type Settlement,
} from "../data/mock"
import type { RoleId } from "../data/roles"
import {
  type Animal,
  type AnimalOperationalStatus,
  type EmpanelledVet,
} from "../data/animals"
import type { Gosala } from "../data/gosalas"
import { initialProfiles, type RoleProfile } from "../data/profiles"
import { api, type RazorpayProof } from "../services/api"
import { wsClient } from "../services/websocket"

export type { Gosala } from "../data/gosalas"

/* ---------------- Regional Governance & Data Migration Types ---------------- */
export type OperationalRegion = {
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

export type OperationalAdminBankDetails = {
  accountHolder: string
  bankName: string
  accountNumber: string
  ifscCode: string
  upiId?: string
  branchName?: string
  isVerified?: boolean
}

export type OperationalAdmin = {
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

export type DataMigrationRecord = {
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

/* ---------------- Professional Toasts & Alerts ---------------- */
export type ToastTone = "ok" | "info" | "danger" | "warn" | "err"
export type Toast = {
  id: string
  msg: string
  tone: ToastTone
  count: number
  timerId?: any
}

export type AppNotification = {
  id: string
  title: string
  message: string
  timestamp: string
  category: "welfare" | "booking" | "transport" | "system"
  tone: ToastTone
  read: boolean
  bookingId?: string
}

const ToastCtx = createContext<{
  notify: (msg: string, tone?: ToastTone) => void
  dismiss: (id: string) => void
}>({
  notify: () => {},
  dismiss: () => {},
})
export const useToast = () => useContext(ToastCtx)

/* ---------------- Pricing Configuration ---------------- */
export type CustomDynamicFee = {
  id: string
  name: string
  type: "fixed" | "percentage"
  value: number
  appliedOn: "base" | "total" | "transport"
  enabled: boolean
  description?: string
}

export type PricingConfig = {
  id?: number
  standardMin: number
  extraUnitMin: number
  extraUnitRate: number
  freeKm: number
  perKm: number
  taxPct: number
  commissionPct: number
  maxDurationMin: number
  bufferMin: number
  rounding: string
  maxRadiusKm?: number
  customFees?: CustomDynamicFee[]
  updatedByRole?: string
  updatedByName?: string
  updatedAt?: string
}

export const defaultPricingConfig: PricingConfig = {
  standardMin: 60,
  extraUnitMin: 30,
  extraUnitRate: 500,
  freeKm: 5,
  perKm: 50,
  taxPct: 12,
  commissionPct: 20,
  maxDurationMin: 240,
  bufferMin: 30,
  rounding: "Nearest ₹10",
  maxRadiusKm: 35,
  customFees: [
    {
      id: "fee-sanctuary-cess",
      name: "Sanctuary Maintenance & Green Grass Cess",
      type: "fixed",
      value: 150,
      appliedOn: "total",
      enabled: true,
      description:
        "Direct contribution to Gaushala fodder storehouse & cow shed upkeep",
    },
    {
      id: "fee-vet-fund",
      name: "Emergency Vet Welfare Protocol Fund",
      type: "percentage",
      value: 2.5,
      appliedOn: "base",
      enabled: true,
      description:
        "Reserved fund for empanelled veterinary doctor visits & cattle vitamins",
    },
  ],
}

export type SlotAvailabilityStatus = "Available" | "Booked" | "Blocked" | "Buffer"

export type SlotCheckResult = {
  available: boolean
  status: SlotAvailabilityStatus
  bookingId?: string
  customer?: string
  reason?: string
}

/* ---------------- Bookings store ---------------- */
type Store = {
  bookings: Booking[]
  animals: Animal[]
  pricingConfig: PricingConfig
  blockedSlots: Record<string, string[]>
  managers: GosalaManager[]
  settlements: Settlement[]
  profiles: Record<RoleId, RoleProfile>
  activeProfile: RoleProfile
  updateProfile: (role: RoleId, updates: Partial<RoleProfile>) => Promise<boolean>
  currentRole: RoleId | null
  setCurrentRole: (r: RoleId | null) => void
  createBooking: (
    b: Booking,
    holdId?: string,
    payment?: RazorpayProof,
  ) => Promise<void>
  managerDecide: (
    id: string,
    confirm: boolean,
    remark: string,
    managerName?: string,
    rejectionCode?: string,
  ) => void
  adminDecide: (
    id: string,
    confirm: boolean,
    remark: string,
    adminName?: string,
  ) => void
  assignDriver: (id: string, driver: string) => Promise<boolean>
  assignPorterTransport: (
    bookingId: string,
    porterData: {
      vehicleType: string
      fare: number
      driverName: string
      driverPhone: string
      driverPlate?: string
      porterBookingId?: string
      trackingUrl?: string
      pickupAddress?: string
      dropAddress?: string
      estimatedPickupMin?: number
      estimatedDropMin?: number
    },
  ) => void
  confirmBovineHandover: (id: string, managerName?: string) => void
  advanceTrip: (id: string) => void
  verifyHandoverOtp: (
    id: string,
    otp: string,
  ) => Promise<{ success: boolean; error?: string }>
  updatePricing: (patch: Partial<PricingConfig>) => Promise<void>
  toggleSlotBlock: (animal: string, date: string, time: string) => void
  updateAnimalStatus: (
    name: string,
    status: AnimalOperationalStatus,
    note?: string,
    welfare?: Pick<Partial<Animal>, "cooldownMinutes" | "maxDailyTrips" | "maxRadiusKm">,
  ) => Promise<boolean>
  checkAnimalAvailability: (
    animal: string,
    date: string,
    time: string,
    durationMin?: number,
  ) => SlotCheckResult
  addAnimal: (animal: Animal) => Promise<boolean>
  verifyAnimal: (name: string, approved: boolean, reason?: string) => Promise<boolean>
  updateAnimal: (name: string, patch: Partial<Animal>) => Promise<boolean>
  deleteAnimal: (name: string) => Promise<boolean>
  refreshAnimals: () => Promise<Animal[]>
  refreshGosalas: () => Promise<Gosala[]>
  vets: EmpanelledVet[]
  addVet: (vet: EmpanelledVet) => Promise<boolean>
  updateVet: (id: string, patch: Partial<EmpanelledVet>) => Promise<boolean>
  deleteVet: (id: string) => Promise<boolean>
  gosalas: Gosala[]
  activeGosalaFilter: string
  setActiveGosalaFilter: (name: string) => void
  activeManagerGosala: string
  setActiveManagerGosala: (name: string) => void
  addGosala: (gosala: Omit<Gosala, "id"> | Gosala) => Promise<Gosala | undefined>
  updateGosala: (id: string, patch: Partial<Gosala>) => Promise<boolean>
  deleteGosala: (id: string) => Promise<boolean>
  addManager: (
    mgr: Omit<GosalaManager, "id" | "assignedDate"> & { gosalas?: string[] },
  ) => Promise<boolean>
  updateManager: (
    id: string,
    patch: Partial<GosalaManager> & { gosalas?: string[] },
  ) => Promise<boolean>
  toggleManagerStatus: (id: string) => Promise<boolean>
  deleteManager: (id: string) => Promise<boolean>
  advanceSettlement: (gosala: string) => void
  approveSettlementBatch: (batch: string) => void
  executeSettlementSweep: (options?: {
    gosala?: string
    cycleType?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
  }) => Promise<any>
  configureSettlementSchedule: (config: {
    autoSweepEnabled?: boolean
    disbursementCycle?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
  }) => Promise<any>
  settlementSchedule: any
  notify: (msg: string, tone?: ToastTone) => void
  patchBookingFromWs: (b: Partial<Booking> & { id: string }) => void
  notifications: AppNotification[]
  markNotificationRead: (id: string) => void
  markAllNotificationsRead: () => void
  clearNotifications: () => void
  isLoading: boolean
  isLoadingProfiles: boolean
  authToken: string | null
  authUser: any | null
  setAuthSession: (token: string, user: any) => void
  clearAuthSession: () => void
  reloadBackendState: () => Promise<void>
  users: any[]
  refreshUsers: () => Promise<any[]>
  addUser: (userData: any) => Promise<any>
  updateUser: (id: string, updates: any) => Promise<any>
  deleteUser: (id: string) => Promise<any>
  operationalAdmins: OperationalAdmin[]
  regions: OperationalRegion[]
  migrationHistory: DataMigrationRecord[]
  refreshOperationalAdmins: () => Promise<OperationalAdmin[]>
  refreshRegions: () => Promise<OperationalRegion[]>
  refreshMigrationHistory: () => Promise<DataMigrationRecord[]>
  addOperationalAdmin: (data: any) => Promise<any>
  toggleOperationalAdminStatus: (id: string, isActive: boolean) => Promise<void>
  addRegion: (data: any) => Promise<any>
  assignRegionAdmin: (regionId: string, adminId: string | null) => Promise<any>
  assignGosalaAdmin: (
    gosalaId: string,
    adminId: string,
    adminEmail?: string,
    adminName?: string,
  ) => Promise<any>
  migrateOperationalAdminData: (data: any) => Promise<any>
}

const StoreCtx = createContext<Store | null>(null)

export function useStore() {
  const ctx = useContext(StoreCtx)
  if (!ctx) throw new Error("useStore must be used within AppProvider")
  return ctx
}

// Convert "HH:MM" to minutes from midnight
function toMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number)
  return (h || 0) * 60 + (m || 0)
}

export function AppProvider({ children }: { children: ReactNode }) {
  const isFetchingBackendStateRef = useRef(false)

  // Ensure any stale legacy entity caches in localStorage are purged once on app initialization
  useEffect(() => {
    if (typeof window !== "undefined" && window.localStorage) {
      try {
        localStorage.removeItem("gomaa_gosalas")
        localStorage.removeItem("gomaa_sacred_animals")
        localStorage.removeItem("gomaa_empanelled_vets")
        localStorage.removeItem("gomaa_managers")
        localStorage.removeItem("gomaa_settlements")
        localStorage.removeItem("gomaa_bookings")
        localStorage.removeItem("gomaa_role_profiles")
        localStorage.removeItem("gomaa_pricing_config")
        localStorage.removeItem("gomaa_active_manager_gosala")
        localStorage.removeItem("gomaa_manager_share_policies")
        localStorage.removeItem("gomaa_manager_withdrawals")
        localStorage.removeItem("gomaa_animals")
      } catch {}
    }
  }, [])

  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [isLoadingProfiles, setIsLoadingProfiles] = useState<boolean>(true)

  const [bookings, setBookings] = useState<Booking[]>([])
  const [animals, setAnimals] = useState<Animal[]>([])
  const [vets, setVets] = useState<EmpanelledVet[]>([])
  const [gosalas, setGosalas] = useState<Gosala[]>([])
  const [activeGosalaFilter, setActiveGosalaFilter] = useState<string>("ALL")
  const [activeManagerGosala, setActiveManagerGosalaState] =
    useState<string>("")

  const setActiveManagerGosala = useCallback((name: string) => {
    setActiveManagerGosalaState(name)
    setActiveGosalaFilter(name)
  }, [])

  const [pricingConfig, setPricingConfig] =
    useState<PricingConfig>(defaultPricingConfig)
  const [blockedSlots, setBlockedSlots] = useState<Record<string, string[]>>({})
  const [managers, setManagers] = useState<GosalaManager[]>([])
  const [settlements, setSettlements] = useState<Settlement[]>([])
  const [settlementSchedule, setSettlementSchedule] = useState<any>(null)
  const [currentRole, setCurrentRole] = useState<RoleId | null>("customer")
  const [authToken, setAuthTokenState] = useState<string | null>(() => {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return localStorage.getItem("gomaa_auth_token")
      }
    } catch {}
    return null
  })
  const [authUser, setAuthUser] = useState<any | null>(null)
  const [users, setUsers] = useState<any[]>([])
  const [operationalAdmins, setOperationalAdmins] =
    useState<OperationalAdmin[]>([])
  const [regions, setRegions] = useState<OperationalRegion[]>([])
  const [migrationHistory, setMigrationHistory] =
    useState<DataMigrationRecord[]>([])
  const [toasts, setToasts] = useState<Toast[]>([])
  const [notifications, setNotifications] = useState<AppNotification[]>([])

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true } : n)),
    )
  }, [])

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))
  }, [])

  const clearNotifications = useCallback(() => {
    setNotifications([])
  }, [])

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => {
      const target = prev.find((t) => t.id === id)
      if (target?.timerId) clearTimeout(target.timerId)
      return prev.filter((t) => t.id !== id)
    })
  }, [])

  const notify = useCallback(
    (msg: string, tone: ToastTone = "ok") => {
      const id =
        Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

      // Add to persistent notification history
      setNotifications((prev) => [
        {
          id:
            "notif-" +
            Date.now().toString(36) +
            Math.random().toString(36).slice(2, 4),
          title:
            tone === "ok"
              ? "Operation Confirmed"
              : tone === "warn"
                ? "Welfare Notice"
                : tone === "danger" || tone === "err"
                  ? "Constraint Alert"
                  : "System Notice",
          message: msg,
          timestamp: "Just now",
          category:
            msg.toLowerCase().includes("welfare") ||
            msg.toLowerCase().includes("buffer") ||
            msg.toLowerCase().includes("resting") ||
            msg.toLowerCase().includes("blocked")
              ? "welfare"
              : msg.toLowerCase().includes("driver") ||
                  msg.toLowerCase().includes("porter") ||
                  msg.toLowerCase().includes("transit")
                ? "transport"
                : "booking",
          tone,
          read: false,
        },
        ...prev.slice(0, 29),
      ])

      setToasts((prev) => {
        // Deduplication: if an alert with identical message already exists in active list, increment count & refresh timer
        const existingIdx = prev.findIndex((t) => t.msg === msg)
        if (existingIdx !== -1) {
          const updated = [...prev]
          const existing = updated[existingIdx]
          if (existing.timerId) clearTimeout(existing.timerId)

          const timerId = setTimeout(() => {
            dismiss(existing.id)
          }, 3200)

          updated[existingIdx] = {
            ...existing,
            count: existing.count + 1,
            timerId,
          }
          return updated
        }

        // Auto-dismiss after 3.5 seconds
        const timerId = setTimeout(() => {
          dismiss(id)
        }, 3500)

        const newItem: Toast = {
          id,
          msg,
          tone,
          count: 1,
          timerId,
        }

        // Hard cap: maximum 3 visible alerts simultaneously to prevent screen flooding
        const list = [...prev, newItem]
        if (list.length > 3) {
          const removed = list.shift()
          if (removed?.timerId) clearTimeout(removed.timerId)
        }
        return list
      })
    },
    [dismiss],
  )

  const [profiles, setProfiles] = useState<Record<RoleId, RoleProfile>>(
    () => initialProfiles,
  )

  const activeProfile = useMemo(() => {
    return (
      profiles[currentRole || "customer"] ||
      initialProfiles[currentRole || "customer"] ||
      initialProfiles.customer
    )
  }, [profiles, currentRole])

  const saveChange = useCallback(async <T,>(request: () => Promise<T>, success?: string) => {
    try {
      const result = await request()
      if (success) notify(success, "ok")
      return result
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not save the change", "danger")
      return undefined
    }
  }, [notify])

  const updateProfile = useCallback(async (role: RoleId, updates: Partial<RoleProfile>) => {
    const saved = await saveChange(() => api.updateProfile(role, updates), "Profile updated")
    if (!saved) return false
    setProfiles((previous) => ({ ...previous, [role]: saved.profile }))
    setAuthUser((current: { id?: string; userId?: string; name?: string; phone?: string } | null) => current && (current.userId || current.id) === saved.profile.id ? {
      ...current, name: saved.profile.name, phone: saved.profile.phone,
    } : current)
    return true
  }, [saveChange])

  // Sync state from backend on startup and session updates
  const loadBackendState = useCallback(async () => {
    if (isFetchingBackendStateRef.current) return
    isFetchingBackendStateRef.current = true
    setIsLoading(true)
    setIsLoadingProfiles(true)
    try {
      const token =
        typeof window !== "undefined"
          ? localStorage.getItem("gomaa_auth_token")
          : null

      // Step 1: Public operational catalog (safe for unauthenticated visitors)
      const [gosalaRes, prRes, animalRes, vetRes, regRes] = await Promise.all([
        api.getGosalas().catch(() => null),
        api.getPricingConfig().catch(() => null),
        api.getAnimals().catch(() => null),
        api.getVets().catch(() => null),
        api.getRegions().catch(() => null),
      ])

      if (gosalaRes?.gosalas && Array.isArray(gosalaRes.gosalas)) {
        setGosalas(gosalaRes.gosalas)
      }
      if (prRes?.config) {
        setPricingConfig(prRes.config)
      }
      if (animalRes?.animals && Array.isArray(animalRes.animals)) {
        setAnimals(animalRes.animals)
      }
      if (vetRes?.vets && Array.isArray(vetRes.vets)) {
        setVets(vetRes.vets)
      }
      if (regRes?.regions && Array.isArray(regRes.regions)) {
        setRegions(regRes.regions)
      }

      // If no valid auth token is stored, do not dispatch protected admin/user calls that trigger 401s
      if (!token) {
        setAuthUser(null)
        setBookings([])
        setSettlements([])
        setManagers([])
        setUsers([])
        setOperationalAdmins([])
        setMigrationHistory([])
        return
      }

      // Step 2: Authenticated session resolution
      const meRes = await api.getMe().catch(() => null)
      if (meRes?.ok && meRes.user) {
        setAuthUser(meRes.user)
      } else {
        // Token was invalid or expired: clear it to prevent repeated 401/403 request storms
        wsClient.close()
        setAuthTokenState(null)
        setAuthUser(null)
        try {
          if (typeof window !== "undefined" && window.localStorage) {
            localStorage.removeItem("gomaa_auth_token")
          }
        } catch {}
        setBookings([])
        setSettlements([])
        setManagers([])
        setUsers([])
        setOperationalAdmins([])
        setMigrationHistory([])
        return
      }

      const role = meRes.user.role
      const isSuper = role === "super_admin"
      const isAdmin = role === "admin"
      const isManager = role === "manager"
      if (isSuper || isAdmin || isManager) {
        const schedule = await api.getSlotBlocks().catch(() => null)
        if (schedule) {
          const byAnimal: Record<string, string[]> = {}
          for (const block of schedule.blocks) {
            for (const key of [block.animalId, block.animalName]) {
              (byAnimal[`${key}-${block.date}`] ??= []).push(block.timeSlot)
            }
          }
          setBlockedSlots(byAnimal)
        }
      } else {
        setBlockedSlots({})
      }
      const canAccessSettlements = isSuper || isAdmin || isManager
      const canAccessManagers = isSuper || isAdmin || isManager

      // Step 3: Protected rosters & admin data - scoped strictly to role permissions
      const [
        bkRes,
        stRes,
        mgRes,
        profRes,
        usersRes,
        schedRes,
        opsAdminsRes,
        migHistoryRes,
      ] = await Promise.all([
        api.getBookings().catch(() => null),
        canAccessSettlements ? api.getSettlements().catch(() => null) : Promise.resolve(null),
        canAccessManagers ? api.getManagers().catch(() => null) : Promise.resolve(null),
        api.getProfiles().catch(() => null),
        isSuper ? api.getUsers().catch(() => null) : Promise.resolve(null),
        canAccessSettlements ? api.getSettlementSchedule().catch(() => null) : Promise.resolve(null),
        isSuper
          ? api.getOperationalAdmins().catch(() => null)
          : Promise.resolve(null),
        isSuper
          ? api.getMigrationHistory().catch(() => null)
          : Promise.resolve(null),
      ])

      if (isSuper && usersRes?.ok && Array.isArray(usersRes.users)) {
        setUsers(usersRes.users)
      } else {
        setUsers([])
      }
      if (isSuper && opsAdminsRes?.ok && Array.isArray(opsAdminsRes.admins)) {
        setOperationalAdmins(opsAdminsRes.admins)
      } else {
        setOperationalAdmins([])
      }
      if (
        isSuper &&
        migHistoryRes?.ok &&
        Array.isArray(migHistoryRes.history)
      ) {
        setMigrationHistory(migHistoryRes.history)
      } else {
        setMigrationHistory([])
      }
      if (bkRes?.bookings && Array.isArray(bkRes.bookings)) {
        const sanitized = bkRes.bookings.map((b: any) => ({
          ...b,
          handoverOtpVerified: Boolean(b.handoverOtpVerified),
        }))
        setBookings(sanitized)
      }
      if (mgRes?.managers && Array.isArray(mgRes.managers))
        setManagers(mgRes.managers)
      if (stRes?.settlements && Array.isArray(stRes.settlements))
        setSettlements(stRes.settlements)
      if (schedRes?.schedule) setSettlementSchedule(schedRes.schedule)
      if (profRes?.profiles) {
        setProfiles((prev) => ({ ...prev, ...profRes.profiles }))
      }
    } catch (e) {
      console.warn("Backend state init fallback:", e)
    } finally {
      isFetchingBackendStateRef.current = false
      setIsLoading(false)
      setIsLoadingProfiles(false)
    }
  }, [])

  useEffect(() => {
    loadBackendState()
  }, [loadBackendState])

  const setAuthSession = useCallback(
    (token: string, user: any) => {
      if (token !== authToken) wsClient.close()
      setAuthTokenState(token)
      setAuthUser(user)
      try {
        if (typeof window !== "undefined" && window.localStorage) {
          localStorage.setItem("gomaa_auth_token", token)
        }
      } catch {}
      loadBackendState()
    },
    [authToken, loadBackendState],
  )

  const clearAuthSession = useCallback(() => {
    wsClient.close()
    setAuthTokenState(null)
    setAuthUser(null)
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        localStorage.removeItem("gomaa_auth_token")
      }
    } catch {}
    loadBackendState()
  }, [loadBackendState])

  const patch = (id: string, fn: (b: Booking) => Booking) =>
    setBookings((bs) => bs.map((b) => (b.id === id ? fn(b) : b)))

  const patchBookingFromWs = useCallback(
    (incoming: Partial<Booking> & { id: string }) => {
      setBookings((prev) => {
        const idx = prev.findIndex((b) => b.id === incoming.id)
        if (idx === -1) {
          if ((incoming as Booking).customer && (incoming as Booking).animal) {
            return [incoming as Booking, ...prev]
          }
          return prev
        }
        const updated = [...prev]
        updated[idx] = { ...updated[idx], ...incoming }
        return updated
      })
    },
    [],
  )

  const updatePricing = useCallback(async (patchData: Partial<PricingConfig>) => {
    const saved = await saveChange(() => api.updatePricingConfig(patchData, "super_admin"), "Pricing updated")
    if (saved) setPricingConfig(saved.config)
  }, [saveChange])

  const toggleSlotBlock = useCallback(async (animal: string, date: string, time: string) => {
    const key = `${animal}-${date}`
    const saved = await saveChange(() => api.toggleSlotBlock(animal, date, time, !(blockedSlots[key] ?? []).includes(time)))
    if (!saved) return
    setBlockedSlots((previous) => {
      const remaining = (previous[key] ?? []).filter((entry) => entry !== time)
      return { ...previous, [key]: saved.blocked ? [...remaining, time] : remaining }
    })
    notify(saved.blocked ? "Slot blocked" : "Slot reopened", "ok")
  }, [blockedSlots, saveChange, notify])

  const applyAnimal = useCallback((saved: Animal, previousKey?: string) => {
    setAnimals((previous) => {
      const index = previous.findIndex((row) => row.id ? row.id === saved.id : row.name === previousKey && row.gosala === saved.gosala)
      return index < 0 ? [saved, ...previous] : previous.map((row, i) => i === index ? saved : row)
    })
  }, [])

  const updateAnimalStatus = useCallback(async (key: string, status: AnimalOperationalStatus, note?: string,
    welfare?: Pick<Partial<Animal>, "cooldownMinutes" | "maxDailyTrips" | "maxRadiusKm">) => {
    const saved = await saveChange(() => api.updateAnimalStatus(key, status, note, welfare), `Animal marked ${status}`)
    if (saved) applyAnimal(saved.animal, key)
    return Boolean(saved)
  }, [applyAnimal, saveChange])

  const refreshAnimals = useCallback(async (): Promise<Animal[]> => {
    try {
      const res = await api.getAnimals()
      if (res?.animals && Array.isArray(res.animals)) {
        setAnimals(res.animals)
        return res.animals
      }
    } catch (err) {
      console.warn("refreshAnimals background check failed:", err)
    }
    return []
  }, [])

  const refreshGosalas = useCallback(async (): Promise<Gosala[]> => {
    try {
      const res = await api.getGosalas()
      if (res?.gosalas && Array.isArray(res.gosalas)) {
        setGosalas(res.gosalas)
        return res.gosalas
      }
    } catch (err) {
      console.warn("refreshGosalas background check failed:", err)
    }
    return []
  }, [])

  const addAnimal = useCallback(async (animal: Animal) => {
    const saved = await saveChange(() => api.createAnimal(animal), "Animal registered")
    if (saved) applyAnimal(saved.animal)
    return Boolean(saved)
  }, [applyAnimal, saveChange])

  const verifyAnimal = useCallback(async (key: string, approved: boolean, reason?: string) => {
    const saved = await saveChange(() => api.verifyAnimal(key, approved, reason), "Verification saved")
    if (saved) applyAnimal(saved.animal, key)
    return Boolean(saved)
  }, [applyAnimal, saveChange])

  const updateAnimal = useCallback(async (key: string, patch: Partial<Animal>) => {
    const saved = await saveChange(() => api.updateAnimal(key, patch), "Animal details updated")
    if (saved) applyAnimal(saved.animal, key)
    return Boolean(saved)
  }, [applyAnimal, saveChange])

  const deleteAnimal = useCallback(async (key: string) => {
    const saved = await saveChange(() => api.deleteAnimal(key), "Animal removed from the roster")
    if (saved) setAnimals((previous) => previous.filter((row) => row.id !== saved.deleted))
    return Boolean(saved)
  }, [saveChange])

  const addVet = useCallback(async (vet: EmpanelledVet) => {
    const saved = await saveChange(() => api.createVet(vet), "Veterinarian added")
    if (saved) setVets((previous) => [saved.vet, ...previous.filter((row) => row.id !== saved.vet.id)])
    return Boolean(saved)
  }, [saveChange])

  const updateVet = useCallback(async (id: string, patch: Partial<EmpanelledVet>) => {
    const saved = await saveChange(() => api.updateVet(id, patch), "Veterinarian details updated")
    if (saved) setVets((previous) => previous.map((row) => row.id === id ? saved.vet : row))
    return Boolean(saved)
  }, [saveChange])

  const deleteVet = useCallback(async (id: string) => {
    const saved = await saveChange(() => api.deleteVet(id), "Veterinarian removed")
    if (saved) setVets((previous) => previous.filter((row) => row.id !== saved.deleted))
    return Boolean(saved)
  }, [saveChange])

  const addGosala = useCallback(async (data: Omit<Gosala, "id"> | Gosala): Promise<Gosala | undefined> => {
    const saved = await saveChange(() => api.createGosala(data), "Gaushala registered")
    if (!saved) return undefined
    const gosala = { ...data, ...saved.gosala } as Gosala
    setGosalas((previous) => [gosala, ...previous.filter((row) => row.id !== gosala.id)])
    return gosala
  }, [saveChange])

  const updateGosala = useCallback(async (id: string, patch: Partial<Gosala>) => {
    const saved = await saveChange(() => api.updateGosala(id, patch), "Gaushala details updated")
    if (!saved) return false
    setGosalas((previous) => previous.map((row) => row.id === saved.gosala.id ? { ...row, ...saved.gosala } : row))
    if (["baseCowPrice", "baseBullPrice", "baseCalfPrice", "baseBuffaloPrice", "basePairPrice"].some((key) => key in patch)) {
      await refreshAnimals()
    }
    return true
  }, [refreshAnimals, saveChange])

  const deleteGosala = useCallback(async (id: string) => {
    const saved = await saveChange(() => api.deleteGosala(id), "Gaushala removed")
    if (saved) setGosalas((previous) => previous.filter((row) => row.id !== saved.deleted))
    return Boolean(saved)
  }, [saveChange])

  const checkAnimalAvailability = useCallback(
    (
      animal: string,
      date: string,
      time: string,
      durationMin: number = 60,
    ): SlotCheckResult => {
      // 1. Check animal operational status
      const animalObj = animals.find(
        (a) => a.name.toLowerCase() === animal.toLowerCase(),
      )
      if (animalObj) {
        if (animalObj.status === "Vet Care") {
          return {
            available: false,
            status: "Blocked",
            reason: `Animal placed under veterinary care & inspection (${animalObj.healthNotes || "Resting"})`,
          }
        }
        if (animalObj.status === "Heat Hold") {
          return {
            available: false,
            status: "Blocked",
            reason:
              "Animal on heat stress hold (midday thermal threshold exceeded)",
          }
        }
        if (animalObj.status === "Recovering") {
          return {
            available: false,
            status: "Blocked",
            reason:
              "Animal undergoing post-treatment rehabilitation (no commercial transit)",
          }
        }
      }

      const key = `${animal}-${date}`
      const blocked = blockedSlots[key] || []

      // 2. Check manual blocks
      if (blocked.includes(time)) {
        return {
          available: false,
          status: "Blocked",
          reason:
            "Manually blocked by Gosala admin for animal resting / vet inspection",
        }
      }

      // 3. Sacred Welfare Protocol Invariant: Max Daily Trip Limit
      const isCalfOrSenior =
        (animalObj?.ageYears !== undefined &&
          (animalObj.ageYears < 3 || animalObj.ageYears > 10)) ||
        animal.toLowerCase().includes("kesari") ||
        animal.toLowerCase().includes("calf")
      const maxDailyLimit = animalObj?.maxDailyTrips || (isCalfOrSenior ? 1 : 2)

      const activeSameDayBookings = bookings.filter(
        (b) =>
          b.animal.toLowerCase() === animal.toLowerCase() &&
          b.date === date &&
          b.status !== "Rejected" &&
          b.status !== "Cancelled",
      )

      if (activeSameDayBookings.length >= maxDailyLimit) {
        return {
          available: false,
          status: "Blocked",
          reason: `Maximum daily welfare limit reached (${activeSameDayBookings.length}/${maxDailyLimit} sevas scheduled today)`,
        }
      }

      // 4. Sacred Welfare Protocol Invariant: 90-min Resting Cooldown & Dynamic Prep Buffer
      const slotStart = toMinutes(time)
      const slotEnd = slotStart + durationMin
      const welfareBuffer = animalObj?.cooldownMinutes || 90
      const prepBuffer = pricingConfig?.bufferMin ?? 30

      for (const b of activeSameDayBookings) {
        const bStart = toMinutes(b.start)
        const bEnd = toMinutes(b.end)
        const bEndWithCooldown = bEnd + welfareBuffer

        // Direct overlap
        if (slotStart < bEnd && slotEnd > bStart) {
          return {
            available: false,
            status: "Booked",
            bookingId: b.id,
            customer: b.customer,
            reason: `Reserved for booking ${b.id} (${b.start}–${b.end})`,
          }
        }

        // Post-trip resting cooldown
        if (slotStart >= bEnd && slotStart < bEndWithCooldown) {
          const remaining = bEndWithCooldown - slotStart
          return {
            available: false,
            status: "Buffer",
            bookingId: b.id,
            reason: `Mandatory 90-min resting cooldown after trip ${b.id} (${remaining}m remaining)`,
          }
        }

        // Pre-trip preparation buffer
        if (slotEnd > bStart - prepBuffer && slotStart < bStart) {
          return {
            available: false,
            status: "Buffer",
            bookingId: b.id,
            reason: `Pre-dispatch inspection & grooming buffer (${prepBuffer}m) for trip ${b.id}`,
          }
        }
      }

      return { available: true, status: "Available" }
    },
    [animals, blockedSlots, bookings, pricingConfig],
  )

  const createBooking = useCallback(
    async (b: Booking, holdId?: string, payment?: RazorpayProof) => {
      const { booking } = await api.createBooking(b, holdId, payment)
      const saved = { ...b, ...booking, selectedAddons: b.selectedAddons }
      setBookings((previous) => [saved, ...previous.filter((item) => item.id !== saved.id)])
      notify(
        `Booking ${b.id} placed · Payment verified server-side · Sent to manager review`,
        "ok",
      )
      setNotifications((prev) => [
        {
          id: `notif-booking-${b.id}-${Date.now()}`,
          title: "New Booking Request",
          message: `${b.customer || "Devotee"} requested ${b.animal} at ${b.address || "Ceremony Venue"}. Feasibility check required.`,
          timestamp: new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
          category: "booking",
          tone: "ok",
          read: false,
          bookingId: b.id,
        },
        ...prev,
      ])
    },
    [notify],
  )

  const managerDecide = useCallback(
    async (id: string, confirm: boolean, remark: string, _managerName?: string, rejectionCode?: string) => {
      const finalRemark = rejectionCode ? `[${rejectionCode}] ${remark}` : remark
      try {
        const { booking } = await api.managerDecide(id, confirm, finalRemark)
        patch(id, (current) => ({
          ...current,
          status: booking.status,
          managerRemark: booking.managerRemark,
          managerApproval: booking.managerApproval,
        }))
        notify(confirm ? `${id} sent for Operations Admin review` : `${id} rejected by the manager`, confirm ? "ok" : "warn")
      } catch (error) {
        notify(error instanceof Error ? error.message : "Could not save the manager review", "danger")
      }
    },
    [notify],
  )

  const adminDecide = useCallback(
    async (id: string, confirm: boolean, remark: string) => {
      try {
        const { booking } = await api.adminDecide(id, confirm, remark)
        patch(id, (current) => ({
          ...current,
          status: booking.status,
          adminRemark: booking.adminRemark,
          adminApproval: booking.adminApproval,
          managerApproval: booking.managerApproval,
          driverStage: booking.driverStage,
        }))
        notify(confirm ? `${id} confirmed by Operations` : `${id} rejected by Operations`, confirm ? "ok" : "warn")
      } catch (error) {
        notify(error instanceof Error ? error.message : "Could not save the Operations review", "danger")
      }
    },
    [notify],
  )

  const assignDriver = useCallback(
    async (id: string, driver: string) => {
      try {
        const { booking } = await api.assignDriver(id, driver)
        patch(id, (current) => ({
          ...current,
          driver: booking.driver,
          driverStage: booking.driverStage,
          driverPhone: booking.driverPhone,
          driverVehiclePlate: booking.driverVehiclePlate,
          driverVehicleModel: booking.driverVehicleModel,
          driverRating: booking.driverRating,
          driverTotalTrips: booking.driverTotalTrips,
          driverAvatar: booking.driverAvatar,
          isPorter: false,
        }))
        notify(`${booking.driver || driver} assigned to ${id}`, "info")
        return true
      } catch (error) {
        notify(error instanceof Error ? error.message : "Could not assign the driver", "danger")
        return false
      }
    },
    [notify],
  )

  const assignPorterTransport = useCallback(
    (
      bookingId: string,
      porterData: {
        vehicleType: string
        fare: number
        driverName: string
        driverPhone: string
        driverPlate?: string
        porterBookingId?: string
        trackingUrl?: string
        pickupAddress?: string
        dropAddress?: string
        estimatedPickupMin?: number
        estimatedDropMin?: number
      },
    ) => {
      const target = bookings.find((b) => b.id === bookingId)
      if (target) {
        const st = String(target.status).toUpperCase()
        if (st === "REJECTED" || st === "CANCELLED" || st === "REFUNDED" || st === "DECLINED") {
          notify(`Cannot book Porter transportation: booking is ${target.status.toLowerCase()}. No further actions permitted.`, "warn")
          return
        }
      }

      const cityCode = target?.address?.toLowerCase().includes("hyderabad")
        ? "HYD"
        : target?.address?.toLowerCase().includes("pune")
          ? "PUN"
          : target?.address?.toLowerCase().includes("bengaluru") ||
              target?.address?.toLowerCase().includes("bangalore")
            ? "BLR"
            : "HYD"

      const porterBookingId =
        porterData.porterBookingId ||
        `POR-${cityCode}-${Math.floor(10000 + Math.random() * 90000)}`
      const trackingUrl =
        porterData.trackingUrl || `https://porter.in/track?order_id=${porterBookingId}`
      const driverPlate = porterData.driverPlate || "MH 12 QX 4821"

      patch(bookingId, (b) => ({
        ...b,
        driver: `Porter (${porterData.driverName})`,
        driverPhone: porterData.driverPhone,
        driverVehiclePlate: driverPlate,
        driverVehicleModel: porterData.vehicleType,
        driverStage: 1,
        isPorter: true,
        porterBookingId,
        porterVehicleType: porterData.vehicleType,
        porterFare: porterData.fare,
        porterDriverName: porterData.driverName,
        porterDriverPhone: porterData.driverPhone,
        porterDriverPlate: driverPlate,
        porterTrackingUrl: trackingUrl,
        porterPickupAddress: porterData.pickupAddress || b.gosala,
        porterDropAddress: porterData.dropAddress || b.address,
        porterEstimatedPickupMin: porterData.estimatedPickupMin || 8,
        porterEstimatedDropMin: porterData.estimatedDropMin || 25,
        porterStatus: "Dispatched",
      }))
      notify(
        `🚀 Porter 3rd-Party Transport Dispatched (${porterBookingId}) · ${porterData.driverName} (${driverPlate})`,
        "ok",
      )
    },
    [notify, bookings],
  )

  const confirmBovineHandover = useCallback(async (id: string) => {
    const saved = await saveChange(() => api.handoverBovine(id), "Boarding confirmed")
    if (saved?.booking) patch(id, (booking) => ({
      ...booking,
      driverStage: saved.booking.driverStage,
      status: saved.booking.status,
      bovineHandedOver: saved.booking.bovineHandedOver,
      bovineHandedOverAt: saved.booking.bovineHandedOverAt,
    }))
  }, [saveChange])

  const advanceTrip = useCallback(async (id: string) => {
    try {
      const { booking } = await api.advanceTripStage(id)
      patch(id, (current) => ({ ...current, driverStage: booking.driverStage, status: booking.status }))
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not advance the trip", "danger")
    }
  }, [notify])

  const verifyHandoverOtp = useCallback(async (id: string, otp: string) => {
    try {
      const { success, booking } = await api.verifyHandoverOtp(id, otp)
      if (!success) return { success: false, error: "Handover could not be verified" }
      patch(id, (current) => ({
        ...current,
        status: booking.status,
        driverStage: booking.driverStage,
        handoverOtpVerified: booking.handoverOtpVerified,
        handoverOtpVerifiedAt: booking.handoverOtpVerifiedAt,
      }))
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Could not verify handover" }
    }
  }, [])

  const refreshUsers = useCallback(async () => {
    try {
      const res = await api.getUsers()
      if (res?.ok && Array.isArray(res.users)) {
        setUsers(res.users)
        return res.users
      }
    } catch {}
    return []
  }, [])

  const addManager = useCallback(async (manager: Omit<GosalaManager, "id" | "assignedDate">) => {
    const saved = await saveChange(() => api.addManager(manager), "Manager registered")
    if (!saved) return false
    setManagers((previous) => [saved.manager, ...previous.filter((row) => row.id !== saved.manager.id)])
    await Promise.all([refreshUsers(), refreshGosalas()])
    return true
  }, [saveChange, refreshUsers, refreshGosalas])

  const updateManager = useCallback(async (id: string, patch: Partial<GosalaManager>) => {
    const saved = await saveChange(() => api.updateManager(id, patch), "Manager details updated")
    if (!saved) return false
    setManagers((previous) => previous.map((row) => row.id === id ? saved.manager : row))
    await refreshGosalas()
    return true
  }, [saveChange, refreshGosalas])

  const toggleManagerStatus = useCallback(async (id: string) => {
    const saved = await saveChange(() => api.toggleManagerStatus(id), "Manager status updated")
    if (saved) setManagers((previous) => previous.map((row) => row.id === id ? saved.manager : row))
    return Boolean(saved)
  }, [saveChange])

  const deleteManager = useCallback(async (id: string) => {
    const saved = await saveChange(() => api.deleteManager(id), "Manager removed")
    if (!saved) return false
    setManagers((previous) => previous.filter((row) => row.id !== id))
    await Promise.all([refreshUsers(), refreshGosalas()])
    return true
  }, [saveChange, refreshUsers, refreshGosalas])

  const advanceSettlement = useCallback(async (gosala: string) => {
    await saveChange(() => api.advanceSettlement(gosala))
  }, [saveChange])

  const approveSettlementBatch = useCallback(async (batch: string) => {
    await saveChange(() => api.approveSettlementBatch(batch))
  }, [saveChange])

  const executeSettlementSweep = useCallback(
    async (options?: {
      gosala?: string
      cycleType?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
    }) => {
      try {
        const res = await api.executeSettlementSweep(options)
        if (res && res.success) {
          notify(
            res.message ||
              `Automated sweep completed: ₹${res.totalDisbursed?.toLocaleString(
                "en-IN",
              )} disbursed.`,
            "ok",
          )
          // Refresh settlements and schedule
          const [stRes, schedRes] = await Promise.all([
            api.getSettlements().catch(() => null),
            api.getSettlementSchedule().catch(() => null),
          ])
          if (stRes?.settlements && Array.isArray(stRes.settlements)) {
            setSettlements(stRes.settlements)
          }
          if (schedRes?.schedule) {
            setSettlementSchedule(schedRes.schedule)
          }
          return res
        }
      } catch (err: any) {
        notify(
          err?.message || "Failed to execute automated settlement sweep",
          "err",
        )
        throw err
      }
    },
    [notify],
  )

  const configureSettlementSchedule = useCallback(
    async (cfg: {
      autoSweepEnabled?: boolean
      disbursementCycle?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
    }) => {
      try {
        const res = await api.configureSettlementSchedule(cfg)
        if (res?.schedule) {
          setSettlementSchedule(res.schedule)
          notify("Automated settlement schedule preferences updated", "ok")
          return res.schedule
        }
      } catch (err: any) {
        notify("Failed to update settlement schedule preferences", "err")
      }
    },
    [notify],
  )

  const addUser = useCallback(
    async (userData: any) => {
      try {
        const res = await api.createUser(userData)
        if (res?.ok) {
          notify(`User ${userData.name || ""} created successfully`, "ok")
          refreshUsers()
          if (userData.role === "manager" || userData.role === "admin") {
            api
              .getManagers()
              .then((mgRes) => {
                if (mgRes?.managers && Array.isArray(mgRes.managers)) {
                  setManagers(mgRes.managers)
                }
              })
              .catch(() => {})
          }
          return res.user || res
        }
        notify(res?.error || "Failed to create user", "err")
        return null
      } catch (err: any) {
        notify(err.message || "Failed to create user", "err")
        return null
      }
    },
    [notify, refreshUsers],
  )

  const updateUser = useCallback(
    async (id: string, updates: any) => {
      try {
        const res = await api.updateUser(id, updates)
        if (res?.ok) {
          notify("User updated successfully", "ok")
          refreshUsers()
          return res.user
        }
      } catch (err: any) {
        notify(err.message || "Failed to update user", "err")
      }
    },
    [notify, refreshUsers],
  )

  const deleteUser = useCallback(
    async (id: string) => {
      try {
        const res = await api.deleteUser(id)
        if (res?.ok) {
          notify("User removed from platform", "ok")
          setUsers((prev) =>
            prev.filter(
              (u) =>
                u.id !== id &&
                (u as any).uniqueId !== id &&
                u.email?.toLowerCase() !== id.toLowerCase(),
            ),
          )
        }
      } catch (err: any) {
        setUsers((prev) =>
          prev.filter(
            (u) =>
              u.id !== id &&
              (u as any).uniqueId !== id &&
              u.email?.toLowerCase() !== id.toLowerCase(),
          ),
        )
        notify("User removed from platform", "ok")
      }
    },
    [notify],
  )

  const refreshOperationalAdmins = useCallback(async () => {
    try {
      const res = await api.getOperationalAdmins()
      if (res?.ok && Array.isArray(res.admins)) {
        setOperationalAdmins(res.admins)
        return res.admins
      }
    } catch {}
    return []
  }, [])

  const refreshRegions = useCallback(async () => {
    try {
      const res = await api.getRegions()
      if (res?.ok && Array.isArray(res.regions)) {
        setRegions(res.regions)
        return res.regions
      }
    } catch {}
    return []
  }, [])

  const refreshMigrationHistory = useCallback(async () => {
    try {
      const res = await api.getMigrationHistory()
      if (res?.ok && Array.isArray(res.history)) {
        setMigrationHistory(res.history)
        return res.history
      }
    } catch {}
    return []
  }, [])

  const addRegion = useCallback(
    async (regionData: any) => {
      try {
        const res = await api.createRegion(regionData)
        if (res?.ok && res.region) {
          setRegions((prev) => {
            const cleanState = (res.region.state || "").trim().toLowerCase()
            const cleanDistrict = (res.region.district || "").trim().toLowerCase()
            const filtered = prev.filter(
              (r) =>
                !(
                  (r.state || "").trim().toLowerCase() === cleanState &&
                  (r.district || "").trim().toLowerCase() === cleanDistrict
                ),
            )
            return [res.region, ...filtered]
          })
          notify(
            `Operational region '${res.region.name}' successfully established`,
            "ok",
          )
          refreshOperationalAdmins()
          return res.region
        }
      } catch (err: any) {
        notify(err.message || "Failed to create region", "err")
        throw err
      }
    },
    [notify, refreshOperationalAdmins],
  )

  const assignRegionAdmin = useCallback(
    async (regionId: string, adminId: string | null) => {
      try {
        const res = await api.assignRegionAdmin(regionId, adminId)
        if (res?.ok && res.region) {
          setRegions((prev) =>
            prev.map((r) => (r.id === regionId ? res.region : r)),
          )
          await refreshOperationalAdmins()
          notify(
            adminId
              ? "Operational Admin appointed to region successfully"
              : "Region unassigned from Operational Admin",
            "ok",
          )
          return res.region
        }
      } catch (err: any) {
        notify(err.message || "Failed to assign admin to region", "err")
        throw err
      }
    },
    [notify, refreshOperationalAdmins],
  )

  const addOperationalAdmin = useCallback(
    async (adminData: any) => {
      try {
        const res = await api.createOperationalAdmin(adminData)
        if (res?.ok && res.admin) {
          setOperationalAdmins((prev) => [res.admin, ...prev])
          await refreshRegions()
          notify(
            `Operational Admin '${res.admin.name}' successfully onboarded with verified settlement account`,
            "ok",
          )
          return res.admin
        }
      } catch (err: any) {
        notify(err.message || "Failed to create operational admin", "err")
        throw err
      }
    },
    [notify, refreshRegions],
  )

  const toggleOperationalAdminStatus = useCallback(
    async (adminId: string, isActive: boolean) => {
      try {
        const res = await api.toggleOperationalAdminStatus(adminId, isActive)
        if (res?.ok) {
          setOperationalAdmins((prev) =>
            prev.map((a) => (a.id === adminId ? { ...a, isActive } : a)),
          )
          notify(
            isActive
              ? "Operational Admin activated successfully"
              : "Operational Admin deactivated · Territory pending reassignment or migration",
            isActive ? "ok" : "warn",
          )
        }
      } catch (err: any) {
        notify(err.message || "Failed to update admin status", "err")
        throw err
      }
    },
    [notify],
  )

  const migrateOperationalAdminData = useCallback(
    async (data: any) => {
      try {
        const res = await api.migrateOperationalAdminData(data)
        if (res?.ok && res.certificate) {
          setMigrationHistory((prev) => [res.certificate, ...prev])
          await Promise.all([
            refreshOperationalAdmins(),
            refreshRegions(),
            refreshGosalas(),
          ])
          notify(
            `Data migration complete · ${res.certificate.transferredGosalas?.length || 0} Gaushalas transferred to ${res.certificate.targetAdminName}`,
            "ok",
          )
          return res.certificate
        }
      } catch (err: any) {
        notify(err.message || "Failed to execute data migration", "err")
        throw err
      }
    },
    [notify, refreshOperationalAdmins, refreshRegions, refreshGosalas],
  )

  const assignGosalaAdmin = useCallback(
    async (
      gosalaId: string,
      adminId: string,
      adminEmail?: string,
      adminName?: string,
    ) => {
      try {
        const res = await api.assignGosalaAdmin(
          gosalaId,
          adminId,
          adminEmail,
          adminName,
        )
        if (res?.ok && res.gosala) {
          setGosalas((prev) =>
            prev.map((g) => (g.id === gosalaId ? { ...g, ...res.gosala } : g)),
          )
          await Promise.all([refreshGosalas(), refreshOperationalAdmins()])
          notify(
            res.message || "Gaushala reassigned to Operational Admin successfully",
            "ok",
          )
          return res.gosala
        }
      } catch (err: any) {
        notify(err.message || "Failed to reassign Gaushala", "err")
        throw err
      }
    },
    [notify, refreshGosalas, refreshOperationalAdmins],
  )

  const store = useMemo(
    () => ({
      bookings,
      animals,
      pricingConfig,
      blockedSlots,
      managers,
      settlements,
      currentRole,
      setCurrentRole,
      createBooking,
      managerDecide,
      adminDecide,
      assignDriver,
      assignPorterTransport,
      confirmBovineHandover,
      advanceTrip,
      verifyHandoverOtp,
      updatePricing,
      toggleSlotBlock,
      updateAnimalStatus,
      checkAnimalAvailability,
      addAnimal,
      verifyAnimal,
      updateAnimal,
      deleteAnimal,
      refreshAnimals,
      refreshGosalas,
      vets,
      addVet,
      updateVet,
      deleteVet,
      gosalas,
      activeGosalaFilter,
      setActiveGosalaFilter,
      activeManagerGosala,
      setActiveManagerGosala,
      addGosala,
      updateGosala,
      deleteGosala,
      addManager,
      updateManager,
      toggleManagerStatus,
      deleteManager,
      advanceSettlement,
      approveSettlementBatch,
      executeSettlementSweep,
      configureSettlementSchedule,
      settlementSchedule,
      notify,
      patchBookingFromWs,
      notifications,
      markNotificationRead,
      markAllNotificationsRead,
      clearNotifications,
      profiles,
      activeProfile,
      updateProfile,
      isLoading,
      isLoadingProfiles,
      authToken,
      authUser,
      setAuthSession,
      clearAuthSession,
      reloadBackendState: loadBackendState,
      users,
      refreshUsers,
      addUser,
      updateUser,
      deleteUser,
      operationalAdmins,
      regions,
      migrationHistory,
      refreshOperationalAdmins,
      refreshRegions,
      refreshMigrationHistory,
      addOperationalAdmin,
      toggleOperationalAdminStatus,
      addRegion,
      assignRegionAdmin,
      assignGosalaAdmin,
      migrateOperationalAdminData,
    }),
    [
      bookings,
      animals,
      vets,
      gosalas,
      activeGosalaFilter,
      activeManagerGosala,
      setActiveManagerGosala,
      pricingConfig,
      blockedSlots,
      managers,
      settlements,
      settlementSchedule,
      profiles,
      activeProfile,
      updateProfile,
      currentRole,
      setCurrentRole,
      createBooking,
      managerDecide,
      adminDecide,
      assignDriver,
      assignPorterTransport,
      confirmBovineHandover,
      advanceTrip,
      verifyHandoverOtp,
      updatePricing,
      toggleSlotBlock,
      updateAnimalStatus,
      checkAnimalAvailability,
      addAnimal,
      verifyAnimal,
      updateAnimal,
      deleteAnimal,
      refreshAnimals,
      refreshGosalas,
      addVet,
      updateVet,
      deleteVet,
      addGosala,
      updateGosala,
      deleteGosala,
      addManager,
      updateManager,
      toggleManagerStatus,
      deleteManager,
      advanceSettlement,
      approveSettlementBatch,
      executeSettlementSweep,
      configureSettlementSchedule,
      notify,
      patchBookingFromWs,
      notifications,
      markNotificationRead,
      markAllNotificationsRead,
      clearNotifications,
      isLoading,
      isLoadingProfiles,
      authToken,
      authUser,
      setAuthSession,
      clearAuthSession,
      loadBackendState,
      users,
      refreshUsers,
      addUser,
      updateUser,
      deleteUser,
      operationalAdmins,
      regions,
      migrationHistory,
      refreshOperationalAdmins,
      refreshRegions,
      refreshMigrationHistory,
      addOperationalAdmin,
      toggleOperationalAdminStatus,
      addRegion,
      assignRegionAdmin,
      assignGosalaAdmin,
      migrateOperationalAdminData,
    ],
  )

  return (
    <ToastCtx.Provider value={{ notify, dismiss }}>
      <StoreCtx.Provider value={store}>
        {children}
        {/* Professional Alert Notification Viewport (Smooth Top-Right Pop-up, Max 4, Deduplicated) */}
        <div className="fixed top-4 right-4 z-[9999] flex flex-col items-end gap-2.5 pointer-events-none max-w-[420px] w-[calc(100vw-32px)] sm:w-full transition-all">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto w-full bg-card/95 backdrop-blur-md border shadow-2xl rounded-md p-3.5 text-[13px] flex items-start gap-3 transition-all duration-300 transform translate-y-0 opacity-100 ease-out border-l-4 animate-[slideInDown_.25s_ease-out] ${
                t.tone === "ok"
                  ? "border-emerald-300 border-l-emerald-600 bg-emerald-50/95 text-emerald-950"
                  : t.tone === "danger" || t.tone === "err"
                    ? "border-red-300 border-l-red-600 bg-red-50/95 text-red-950"
                    : t.tone === "warn"
                      ? "border-amber-300 border-l-amber-600 bg-amber-50/95 text-amber-950"
                      : "border-line-strong border-l-forest bg-paper/95 text-ink"
              }`}
            >
              <div className="shrink-0 mt-0.5">
                {t.tone === "ok" && (
                  <CheckCircle2 size={18} className="text-emerald-700" />
                )}
                {t.tone === "info" && (
                  <Info size={18} className="text-forest" />
                )}
                {(t.tone === "danger" || t.tone === "err") && (
                  <AlertCircle size={18} className="text-red-600" />
                )}
                {t.tone === "warn" && (
                  <AlertTriangle size={18} className="text-amber-700" />
                )}
              </div>

              <div className="flex-1 min-w-0 pr-1">
                <div className="font-semibold text-[10.5px] uppercase tracking-wider mb-0.5 opacity-80">
                  {t.tone === "ok"
                    ? "System Confirmation"
                    : t.tone === "warn"
                      ? "Welfare Notice"
                      : t.tone === "danger" || t.tone === "err"
                        ? "Action Required"
                        : "Governance Notice"}
                </div>
                <div className="font-medium flex items-center gap-1.5 flex-wrap leading-snug text-[12.5px]">
                  <span>{t.msg}</span>
                  {t.count > 1 && (
                    <span className="font-mono text-[10px] bg-ink/15 text-ink px-1.5 py-0.2 rounded-full font-bold">
                      ×{t.count}
                    </span>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={() => dismiss(t.id)}
                className="text-ink-faint hover:text-ink p-1 rounded-sm hover:bg-black/5 transition-colors shrink-0 cursor-pointer"
                aria-label="Dismiss notification"
              >
                <X size={15} />
              </button>
            </div>
          ))}
        </div>
      </StoreCtx.Provider>
    </ToastCtx.Provider>
  )
}
