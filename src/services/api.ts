import type {
  Booking,
  PricingConfig,
  GosalaManager,
  Settlement,
} from "../data/mock"
import type { Animal } from "../data/animals"

const API_BASE = ""

const TOKEN_KEY = "gomaa_auth_token"

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setAuthToken(token: string | null) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token)
    } else {
      localStorage.removeItem(TOKEN_KEY)
    }
  } catch {}
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getAuthToken()
  const authHeaders: Record<string, string> = {}
  if (token) {
    authHeaders["Authorization"] = `Bearer ${token}`
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
      ...(options.headers || {}),
    },
  })
  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({}))
    throw new Error(
      errorBody.error || `API error ${res.status}: ${res.statusText}`,
    )
  }
  return res.json()
}

interface VerifyOtpPayload {
  emailOrPhone: string
  otp: string
}

export type RazorpayProof = {
  paymentId: string
  orderId: string
  signature: string
  amountPaise: number
}

export const api = {
  async login(emailOrPhone: string, roleHint?: string, password?: string) {
    const data = await request<{
      ok: boolean
      token: string
      user: any
    }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: emailOrPhone, roleHint, password }),
    })
    if (data.token) {
      setAuthToken(data.token)
    }
    return data
  },

  async adminLogin(emailOrPhone: string, password?: string) {
    const data = await request<{
      ok: boolean
      token: string
      user: any
      error?: string
    }>("/api/auth/admin-login", {
      method: "POST",
      body: JSON.stringify({ email: emailOrPhone, password }),
    })
    if (data.token) {
      setAuthToken(data.token)
    }
    return data
  },

  async register(data: {
    name: string
    email: string
    phone: string
    role: "super_admin" | "admin" | "manager" | "customer" | "driver"
    password?: string
    customerData?: any
    driverData?: any
    managerData?: any
    adminData?: any
    gosalaId?: string
    gosalaName?: string
  }) {
    const res = await request<{
      ok: boolean
      token: string
      user: any
    }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(data),
    })
    if (res.token) {
      setAuthToken(res.token)
    }
    return res
  },

  async forgotPassword(data: {
    emailOrPhone: string
    channel?: "EMAIL" | "PHONE"
  }) {
    return request<{
      ok: boolean
      message: string
      channel: string
      maskedTarget: string
    }>("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async verifyOtp(data: VerifyOtpPayload) {
    return request<{
      ok: boolean
      resetToken: string
      message: string
    }>("/api/auth/verify-otp", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async resetPassword(data: {
    emailOrPhone: string
    resetToken: string
    newPassword: string
  }) {
    return request<{
      ok: boolean
      message: string
      user?: any
    }>("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async switchContext(targetRole: "super_admin" | "admin") {
    const res = await request<{
      ok: boolean
      token: string
      user: any
    }>("/api/auth/switch-context", {
      method: "POST",
      body: JSON.stringify({ targetRole }),
    })
    if (res.token) {
      setAuthToken(res.token)
    }
    return res
  },

  async getUsers() {
    const role =
      typeof window !== "undefined"
        ? localStorage.getItem("gomaa_auth_role")
        : null
    if (role && role !== "admin" && role !== "super_admin" && role !== "manager") {
      return { ok: true, users: [] }
    }
    return request<{
      ok: boolean
      users: any[]
    }>("/api/users")
  },

  async createUser(data: any) {
    return request<{
      ok: boolean
      user: any
      error?: string
    }>("/api/users", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async updateUser(id: string, updates: any) {
    return request<{
      ok: boolean
      user: any
    }>(`/api/users/${id}`, {
      method: "PUT",
      body: JSON.stringify(updates),
    })
  },

  async deleteUser(id: string) {
    return request<{
      ok: boolean
      deleted: string
    }>(`/api/users/${id}`, {
      method: "DELETE",
    })
  },

  async getMe() {
    const token = getAuthToken()
    if (!token) {
      return { ok: false, user: null }
    }
    try {
      return await request<{
        ok: boolean
        user: any
      }>("/api/auth/me")
    } catch (err: any) {
      if (
        err.message?.includes("401") ||
        err.message?.toLowerCase().includes("unauthenticated")
      ) {
        setAuthToken(null)
        try {
          localStorage.removeItem("gomaa_auth_user")
          localStorage.setItem("gomaa_auth_role", "login")
        } catch {}
      }
      return { ok: false, user: null }
    }
  },

  async getAccounts() {
    return request<{
      ok: boolean
      accounts: any[]
    }>("/api/auth/accounts")
  },

  logout() {
    setAuthToken(null)
  },

  async getHealth() {
    return request<{
      ok: boolean
      timestamp: string
    }>("/api/health")
  },

  async getAvailability(
    animal: string,
    date: string,
    time: string,
    duration: number = 60,
    gosala?: string,
  ) {
    const q = new URLSearchParams({
      animal,
      date,
      time,
      duration: String(duration),
      ...(gosala ? { gosala } : {}),
    })
    return request<{
      available: boolean
      status: string
      bookingId?: string
      customer?: string
      reason?: string
    }>(`/api/availability?${q.toString()}`)
  },

  async holdSlot(params: {
    animal: string
    gosala?: string
    date: string
    start: string
    durationMin: number
    customerName: string
  }) {
    return request<{
      success: boolean
      hold?: any
      reason?: string
    }>("/api/hold", {
      method: "POST",
      body: JSON.stringify(params),
    })
  },

  async releaseHold(holdId: string) {
    return request<{ released: boolean }>("/api/hold/release", {
      method: "POST",
      body: JSON.stringify({ holdId }),
    })
  },

  async calculatePrice(params: {
    durationMin: number
    destinationLat: number
    destinationLng: number
    gosalaId?: string
    gosala?: string
    animal?: string
    selectedAddons?: Array<{ id: string; qty: number }>
    pairService?: boolean
  }) {
    return request<any>("/api/pricing/calculate", {
      method: "POST",
      body: JSON.stringify(params),
    })
  },

  async getBookings() {
    return request<{ bookings: Booking[] }>("/api/bookings")
  },

  async createBooking(
    booking: Booking,
    holdId?: string,
    payment?: RazorpayProof,
  ) {
    return request<{ booking: Booking }>("/api/bookings", {
      method: "POST",
      body: JSON.stringify({
        booking,
        holdId,
        quoteToken: (booking as any).quoteToken,
        payment,
      }),
    })
  },

  async createRazorpayOrder(params: { quoteToken: string; holdId: string }) {
    return request<{
      ok: boolean
      orderId: string
      amountPaise: number
      currency: string
      keyId: string
      isSynthetic?: boolean
    }>("/api/payments/razorpay/order", {
      method: "POST",
      body: JSON.stringify(params),
    })
  },

  async createSyntheticPaymentProof(params: { orderId: string; amountPaise: number }) {
    return request<RazorpayProof>("/api/payments/razorpay/synthetic-proof", {
      method: "POST",
      body: JSON.stringify(params),
    })
  },

  async managerDecide(
    id: string,
    confirm: boolean,
    remark: string,
    managerName?: string,
    userId?: string,
  ) {
    return request<{ booking: Booking }>(`/api/bookings/${id}/manager-decide`, {
      method: "POST",
      body: JSON.stringify({ confirm, remark, managerName, userId }),
    })
  },

  async adminDecide(
    id: string,
    confirm: boolean,
    remark: string,
    adminName?: string,
    userId?: string,
  ) {
    return request<{ booking: Booking }>(`/api/bookings/${id}/admin-decide`, {
      method: "POST",
      body: JSON.stringify({ confirm, remark, adminName, userId }),
    })
  },

  async assignDriver(
    id: string,
    driver: string,
    driverDetails?: {
      driverPhone?: string
      driverVehiclePlate?: string
      driverVehicleModel?: string
      driverRating?: number
      driverTotalTrips?: number
      driverAvatar?: string | null
    },
  ) {
    return request<{ booking: Booking }>(`/api/bookings/${id}/assign-driver`, {
      method: "POST",
      body: JSON.stringify({ driver, ...driverDetails }),
    })
  },

  async advanceTripStage(id: string) {
    return request<{ booking: Booking }>(`/api/bookings/${id}/advance-stage`, {
      method: "POST",
    })
  },

  async verifyHandoverOtp(id: string, otp: string) {
    return request<{
      success: boolean
      message: string
      booking: Booking
    }>(`/api/bookings/${id}/verify-handover-otp`, {
      method: "POST",
      body: JSON.stringify({ otp }),
    })
  },

  async handoverBovine(id: string, managerName?: string) {
    return request<{
      success: boolean
      booking: Booking
    }>(`/api/bookings/${id}/handover-bovine`, {
      method: "POST",
      body: JSON.stringify({ managerName }),
    })
  },

  async getManagers() {
    return request<{ managers: GosalaManager[] }>("/api/managers")
  },

  async addManager(mgr: Omit<GosalaManager, "id" | "assignedDate">) {
    return request<{ manager: GosalaManager }>("/api/managers", {
      method: "POST",
      body: JSON.stringify(mgr),
    })
  },

  async updateManager(id: string, patch: Partial<GosalaManager>) {
    return request<{ manager: GosalaManager }>(`/api/managers/${id}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    })
  },

  async toggleManagerStatus(id: string) {
    return request<{ manager: GosalaManager }>(`/api/managers/${id}/toggle`, {
      method: "PATCH",
    })
  },

  async deleteManager(id: string) {
    return request<{ success: boolean }>(`/api/managers/${id}`, {
      method: "DELETE",
    })
  },

  async getWalletBalance() {
    return request<{
      ok: boolean
      walletId: string
      userId: string
      balanceRupees: number
      balancePaise: string
      currency: string
      isActive: boolean
    }>("/api/wallet/balance")
  },

  async getWalletTransactions(limit = 20) {
    return request<{
      ok: boolean
      transactions: any[]
    }>(`/api/wallet/transactions?limit=${limit}`)
  },

  async adminCreditWallet(payload: {
    userId?: string
    email?: string
    amountRupees: number
    purpose?: string
    description?: string
  }) {
    return request<{
      ok: boolean
      message: string
      balance: any
      transactionId?: string
    }>("/api/wallet/credit", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  },

  async withdrawWallet(payload: {
    amountRupees: number
    mode?: "IMPS" | "RTGS"
    bankName?: string
    accountMasked?: string
    ifsc?: string
  }) {
    return request<{
      ok: boolean
      message: string
      balance?: any
      transactionId?: string
    }>("/api/wallet/withdraw", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  },

  async getPricingConfig() {
    return request<{ config: PricingConfig }>("/api/pricing-config")
  },

  async updatePricingConfig(
    config: Partial<PricingConfig>,
    role: string = "super_admin",
  ) {
    return request<{ config: PricingConfig }>("/api/pricing-config", {
      method: "PUT",
      body: JSON.stringify({ ...config, role }),
    })
  },

  async getSettlements() {
    return request<{ settlements: Settlement[] }>("/api/settlements")
  },

  async advanceSettlement(gosala: string) {
    return request<{ settlement: Settlement }>("/api/settlements/advance", {
      method: "POST",
      body: JSON.stringify({ gosala }),
    })
  },

  async approveSettlementBatch(batch: string) {
    return request<{
      success: boolean
      batch: string
    }>("/api/settlements/batch-approve", {
      method: "POST",
      body: JSON.stringify({ batch }),
    })
  },

  async toggleSlotBlock(animal: string, date: string, time: string, blocked?: boolean) {
    return request<{
      blocked: boolean
    }>("/api/slots/toggle-block", {
      method: "POST",
      body: JSON.stringify({ animal, date, time, blocked }),
    })
  },

  async getSlotBlocks() {
    return request<{ blocks: { animalName: string; animalId: string; date: string; timeSlot: string }[] }>("/api/slots/blocks")
  },

  async verifyAnimal(name: string, approved: boolean, reason?: string) {
    return request<{ ok: boolean; animal: any }>(
      `/api/animals/${encodeURIComponent(name)}/verify`,
      {
        method: "POST",
        body: JSON.stringify({ approved, reason }),
      },
    )
  },

  async setTripStage(id: string, stage: number) {
    return request<{ booking: Booking }>(`/api/bookings/${id}/set-stage`, {
      method: "POST",
      body: JSON.stringify({ stage }),
    })
  },

  async sendTelemetry(id: string, payload: any) {
    return request<{ ok: boolean }>(`/api/bookings/${id}/telemetry`, {
      method: "POST",
      body: JSON.stringify(payload),
    })
  },

  async getDriverLocation(bookingId: string) {
    return request<{
      ok: boolean
      location: any
    }>(`/api/bookings/${bookingId}/driver-location`)
  },

  async updateAnimalStatus(
    name: string,
    status: string,
    reason?: string,
    welfare?: Pick<Partial<Animal>, "cooldownMinutes" | "maxDailyTrips" | "maxRadiusKm">,
  ) {
    return request<{
      success: boolean
      animal: Animal
    }>(`/api/animals/${encodeURIComponent(name)}/status`, {
      method: "POST",
      body: JSON.stringify({ status, reason, ...welfare }),
    })
  },

  async getCustomerDetails(bookingId: string) {
    return request<{
      ok: boolean
      details: any
    }>(`/api/bookings/${bookingId}/customer-details`)
  },

  async getProfiles() {
    return request<{ profiles: Record<string, any> }>("/api/profiles")
  },

  async getProfile(role: string) {
    return request<{ profile: any }>(`/api/profiles/${role}`)
  },

  async updateProfile(role: string, data: any) {
    return request<{
      success: boolean
      profile: any
    }>(`/api/profiles/${role}`, {
      method: "PUT",
      body: JSON.stringify(data),
    })
  },

  async getGosalas() {
    return request<{
      ok: boolean
      gosalas: any[]
    }>("/api/gosalas")
  },

  async createGosala(data: any) {
    return request<{
      ok: boolean
      gosala: any
    }>("/api/gosalas", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async updateGosala(id: string, data: any) {
    return request<{
      ok: boolean
      gosala: any
    }>(`/api/gosalas/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    })
  },

  async assignGosalaAdmin(
    gosalaId: string,
    adminId: string,
    adminEmail?: string,
    adminName?: string,
  ) {
    return request<{
      ok: boolean
      gosala: any
      message?: string
    }>(`/api/gosalas/${encodeURIComponent(gosalaId)}/admin`, {
      method: "PATCH",
      body: JSON.stringify({ adminId, adminEmail, adminName }),
    })
  },

  async deleteGosala(id: string) {
    return request<{
      ok: boolean
      deleted: string
    }>(`/api/gosalas/${encodeURIComponent(id)}`, {
      method: "DELETE",
    })
  },

  async getAnimals() {
    return request<{
      ok: boolean
      animals: any[]
    }>("/api/animals")
  },

  async createAnimal(animal: any) {
    return request<{
      ok: boolean
      animal: any
    }>("/api/animals", {
      method: "POST",
      body: JSON.stringify(animal),
    })
  },

  async updateAnimal(name: string, data: any) {
    return request<{
      ok: boolean
      animal: any
    }>(`/api/animals/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    })
  },

  async deleteAnimal(name: string) {
    return request<{
      ok: boolean
      deleted: string
    }>(`/api/animals/${encodeURIComponent(name)}`, {
      method: "DELETE",
    })
  },

  async getVets() {
    return request<{
      ok: boolean
      vets: any[]
    }>("/api/vets")
  },

  async createVet(vet: any) {
    return request<{
      ok: boolean
      vet: any
    }>("/api/vets", {
      method: "POST",
      body: JSON.stringify(vet),
    })
  },

  async updateVet(id: string, data: any) {
    return request<{
      ok: boolean
      vet: any
    }>(`/api/vets/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    })
  },

  async deleteVet(id: string) {
    return request<{
      ok: boolean
      deleted: string
    }>(`/api/vets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    })
  },

  async executeSettlementSweep(options?: {
    gosala?: string
    cycleType?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
  }) {
    return request<{
      success: boolean
      disbursedBatches: any[]
      totalDisbursed: number
      totalRetained: number
      cycle: string
      message: string
    }>("/api/settlements/sweep", {
      method: "POST",
      body: JSON.stringify(options || {}),
    })
  },

  async getSettlementSchedule() {
    return request<{
      schedule: {
        autoSweepEnabled: boolean
        disbursementCycle: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
        nextScheduledRun: string
        lastSweepAt: string | null
        totalBatchesPaid: number
        totalDisbursedAmount: number
        pendingEscrowAmount: number
        activeCustodianPool: string
      }
    }>("/api/settlements/schedule")
  },

  async configureSettlementSchedule(config: {
    autoSweepEnabled?: boolean
    disbursementCycle?: "CONTINUOUS_T_PLUS_ONE" | "WEEKLY"
  }) {
    return request<{
      success: boolean
      schedule: any
    }>("/api/settlements/schedule/configure", {
      method: "POST",
      body: JSON.stringify(config),
    })
  },

  async getHubs() {
    return request<{
      ok: boolean
      hubs: any[]
    }>("/api/hubs")
  },

  async createHub(hubData: {
    state: string
    city: string
    name: string
    zone?: string
    lat: number
    lng: number
    defaultMaxRadiusKm?: number
    pincodePrefixes?: string[]
  }) {
    return request<{
      ok: boolean
      hub: any
    }>("/api/hubs", {
      method: "POST",
      body: JSON.stringify(hubData),
    })
  },

  async searchPlaces(q: string) {
    return request<{
      ok: boolean
      places: any[]
    }>(`/api/places/search?q=${encodeURIComponent(q)}`)
  },

  async resolveGoogleMapsLink(input: string) {
    return request<{
      ok: boolean
      place: any
    }>("/api/places/resolve-link", {
      method: "POST",
      body: JSON.stringify({ input }),
    })
  },

  // Regional Governance & Operational Admins
  async getRegions() {
    return request<{
      ok: boolean
      regions: any[]
    }>("/api/regions")
  },

  async createRegion(data: {
    state: string
    district: string
    name?: string
    zone?: string
    defaultMaxRadiusKm?: number
    pincodePrefixes?: string[]
    assignedAdminId?: string | null
  }) {
    return request<{
      ok: boolean
      region: any
    }>("/api/regions", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async assignRegionAdmin(regionId: string, adminId: string | null) {
    return request<{
      ok: boolean
      region: any
    }>(`/api/regions/${encodeURIComponent(regionId)}/assign`, {
      method: "POST",
      body: JSON.stringify({ adminId }),
    })
  },

  async getOperationalAdmins() {
    return request<{
      ok: boolean
      admins: any[]
    }>("/api/operational-admins")
  },

  async createOperationalAdmin(data: {
    name: string
    email: string
    phone: string
    password?: string
    designation?: string
    department?: string
    bankDetails?: any
    assignedRegionId?: string
  }) {
    return request<{
      ok: boolean
      admin: any
    }>("/api/operational-admins", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async toggleOperationalAdminStatus(adminId: string, isActive: boolean) {
    return request<{
      ok: boolean
      adminId: string
      isActive: boolean
    }>(`/api/operational-admins/${encodeURIComponent(adminId)}/status`, {
      method: "PATCH",
      body: JSON.stringify({ isActive }),
    })
  },

  async migrateOperationalAdminData(data: {
    sourceAdminId: string
    targetAdminId: string
    deactivateSource?: boolean
    transferRegion?: boolean
    targetBankDetails?: any
    notes?: string
  }) {
    return request<{
      ok: boolean
      certificate: any
    }>("/api/operational-admins/migrate", {
      method: "POST",
      body: JSON.stringify(data),
    })
  },

  async getMigrationHistory() {
    return request<{
      ok: boolean
      history: any[]
    }>("/api/operational-admins/migrations")
  },
}
