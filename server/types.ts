export type BookingStatus = "Payment Verified" | "Manager Review" | "Manager Confirmed" | "Admin Review" | "Confirmed" | "In Service" | "Completed" | "Rejected" | "Cancelled" | "Refunded"

export type ApprovalRecord = {
  userId: string
  name: string
  timestamp: string
  remark: string
  isActingManager?: boolean
  actorRole?: string
}

export type Booking = {
  id: string
  customer: string
  phone: string
  gosala: string
  animal: string
  animalType: "Cow" | "Calf" | "Bull"
  date: string
  start: string
  end: string
  durationMin: number
  address: string
  distanceKm: number
  base: number
  extraTime: number
  transport: number
  addons: number
  tax: number
  taxPct?: number
  discount: number
  total: number
  commissionPct: number
  status: BookingStatus
  driver: string | null
  driverStage: number
  paid: boolean
  managerRemark?: string
  adminRemark?: string
  managerApproval?: ApprovalRecord
  adminApproval?: ApprovalRecord
  freeKmSnapshot?: number
  perKmSnapshot?: number
  extraUnitRateSnapshot?: number
  commissionSnapshot?: number
  createdAt?: string
  // Booker Identity & Aadhaar KYC
  customerEmail?: string
  aadhaarNumber?: string
  aadhaarVerified?: boolean
  devoteeGotra?: string
  devoteeFamilyMembers?: string | string[]
  ritualPurpose?: string
  specialInstructions?: string
  devoteeSince?: string
  // Operations Admin Portfolio Governance
  governingAdminName?: string
  governingAdminEmail?: string
  // Dynamic Customer Animal Received & Handover OTP Security
  handoverOtp?: string
  handoverOtpVerified?: boolean
  handoverOtpVerifiedAt?: string | null

  // Rich Swiggy/Uber Driver Profile & Cattle Ambulance Specs
  driverPhone?: string | null
  driverVehiclePlate?: string | null
  driverVehicleModel?: string | null
  driverRating?: number | null
  driverTotalTrips?: number | null
  driverAvatar?: string | null
  paymentProvider?: string
  paymentOrderId?: string
  paymentId?: string
  walletTxId?: string
  customerLat?: number
  customerLng?: number
  selectedAddons?: Array<{ id: string; qty: number }>
  bovineHandedOver?: boolean
  bovineHandedOverAt?: string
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
  updatedByRole?: string
  updatedByName?: string
  updatedAt?: string
}

export type GosalaManager = {
  id: string
  userId?: string
  rawUserId?: string
  name: string
  email: string
  phone: string
  password?: string
  gosala: string
  gosalas?: string[]
  gosalaIds?: string[]
  region: string
  status: "Active" | "Inactive"
  assignedDate: string
  animalsCount: number
}

export type Settlement = {
  gosala: string
  bookings: number
  gross: number
  commissionPct: number
  status: "Pending" | "Approved" | "Processing" | "Paid" | "Failed"
  batch: string
}

export type SlotHold = {
  holdId: string
  animal: string
  date: string
  start: string
  durationMin: number
  expiresAt: number // unix epoch ms
  customerName: string
}
