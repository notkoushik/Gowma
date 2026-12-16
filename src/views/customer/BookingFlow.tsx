import AddressMapPicker, { type PickedPlace } from "./AddressMapPicker"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  CreditCard,
  Lock,
  MapPin,
  Minus,
  Plus,
  QrCode,
  ShieldCheck,
  Timer,
  X,
  Camera,
  Eye,
  Sparkles,
  Building2,
  Crosshair,
  Trash2,
  Navigation,
  FileText,
} from "lucide-react"
import SevaTaxInvoiceModal from "../../components/SevaTaxInvoiceModal"
import { getAnimalPhoto, type Animal, type AnimalType } from "../../data/animals"
import { type Gosala } from "../../data/customer"
import { DEFAULT_GOSALA_OFFERINGS } from "../../data/gosalas"
import {
  getOfferingImage,
  DEFAULT_OFFERING_FALLBACK_IMAGE,
} from "../../utils/offeringImages"
import { inr } from "../../data/mock"
import { useStore } from "../../store/store"
import { api, type RazorpayProof } from "../../services/api"
import CattleAndShelterGallery from "../../components/CattleAndShelterGallery"

import {
  findNearestIndianHub,
  calculateRoadDistanceKm,
  INDIAN_REGIONAL_HUBS,
} from "../../data/regions"
import { useDeviceLocation } from "../../hooks/useDeviceLocation"

const steps = ["Date", "Time", "Duration", "Add-ons", "Address", "Pay"]
const weekDays = ["S", "M", "T", "W", "T", "F", "S"]
const standardSlots = [
  "08:00",
  "09:00",
  "10:00",
  "11:00",
  "12:00",
  "13:00",
  "14:00",
  "15:00",
  "16:00",
  "17:00",
]

function Calendar({
  selectedDate,
  onSelect,
}: {
  selectedDate: Date
  onSelect: (d: Date) => void
}) {
  const [viewDate, setViewDate] = useState(
    () => new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1),
  )

  const viewYear = viewDate.getFullYear()
  const viewMonth = viewDate.getMonth()

  const monthLabel = viewDate.toLocaleDateString("en-IN", {
    month: "long",
    year: "numeric",
  })

  const firstDow = new Date(viewYear, viewMonth, 1).getDay()
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate()

  const today = new Date()
  today.setHours(0, 0, 0, 0)

  const handlePrevMonth = () => {
    setViewDate(new Date(viewYear, viewMonth - 1, 1))
  }

  const handleNextMonth = () => {
    setViewDate(new Date(viewYear, viewMonth + 1, 1))
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-3 px-1">
        <span className="font-serif text-[15px] font-semibold text-ink">
          {monthLabel}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handlePrevMonth}
            className="p-1 rounded hover:bg-paper-deep text-ink-soft cursor-pointer transition"
            aria-label="Previous month"
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            onClick={handleNextMonth}
            className="p-1 rounded hover:bg-paper-deep text-ink-soft cursor-pointer transition"
            aria-label="Next month"
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
      <div className="grid grid-cols-7 gap-1 mb-1">
        {weekDays.map((d, i) => (
          <div
            key={i}
            className="text-center font-mono text-[10px] text-ink-faint py-1"
          >
            {d}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {Array.from({ length: firstDow }).map((_, i) => (
          <div key={`empty-${i}`} />
        ))}
        {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((d) => {
          const dateObj = new Date(viewYear, viewMonth, d)
          dateObj.setHours(0, 0, 0, 0)
          const isPast = dateObj.getTime() < today.getTime()
          const isActive =
            selectedDate.getDate() === d &&
            selectedDate.getMonth() === viewMonth &&
            selectedDate.getFullYear() === viewYear

          return (
            <button
              key={d}
              disabled={isPast}
              onClick={() => onSelect(dateObj)}
              className={`h-9 rounded-sm text-[13px] tabular transition-colors ${
                isActive
                  ? "bg-saffron text-white font-medium shadow-xs"
                  : isPast
                    ? "text-ink-faint/30 cursor-not-allowed line-through"
                    : "text-ink hover:bg-saffron-soft cursor-pointer"
              }`}
            >
              {d}
            </button>
          )
        })}
      </div>
    </div>
  )
}

let razorpayScript: Promise<void> | null = null
function loadRazorpayCheckout(): Promise<void> {
  if ((window as any).Razorpay) return Promise.resolve()
  razorpayScript ??= new Promise<void>((resolve, reject) => {
    const el = document.createElement("script")
    el.src = "https://checkout.razorpay.com/v1/checkout.js"
    el.onload = () => resolve()
    el.onerror = () => {
      razorpayScript = null
      reject(
        new Error(
          "Could not load Razorpay. Check your internet connection and try again.",
        ),
      )
    }
    document.head.appendChild(el)
  })
  return razorpayScript
}

export default function BookingFlow({
  animal,
  gosala,
  onClose,
  onPlace,
  onComplete,
  /** Saves the booking on the server once Razorpay has captured the payment */
  /** Called when the customer leaves the success screen */
}: {
  animal: Animal
  gosala: Gosala
  onClose: () => void
  onPlace: (
    summary: import("../CustomerApp").BookingSummary,
    payment: RazorpayProof,
  ) => Promise<void>
  onComplete: () => void
}) {
  const { pricingConfig, checkAnimalAvailability, profiles, authUser, gosalas: storeGosalas } =
    useStore()
  const devoteeName = authUser?.name || profiles?.customer?.name || "Devotee"
  const deviceLocation = useDeviceLocation()

  // Dynamic Pan-India Venue & Landmark Options based on Gaushala's geographic coordinates
  const venueOptions = useMemo(() => {
    const originLat = gosala.lat ?? 18.5074
    const originLng = gosala.lng ?? 73.8077

    const nearestHub = findNearestIndianHub(originLat, originLng).hub

    const sameCityHubs = INDIAN_REGIONAL_HUBS.filter(
      (h) =>
        h.city.toLowerCase() === nearestHub.city.toLowerCase() ||
        h.state.toLowerCase() === nearestHub.state.toLowerCase(),
    ).slice(0, 4)

    const list: { name: string; distanceKm: number; lat: number; lng: number }[] = []

    // 1. If devotee has a detected or active device location, calculate real road distance to this Gaushala
    if (deviceLocation.lat && deviceLocation.lng) {
      const roadDist = Math.max(
        2.5,
        calculateRoadDistanceKm(
          originLat,
          originLng,
          deviceLocation.lat,
          deviceLocation.lng,
        ),
      )
      const userLabel =
        deviceLocation.address ||
        `${deviceLocation.city || nearestHub.city} (Current Devotee Location)`
      list.push({
        name: `Current Location: ${userLabel}`,
        distanceKm: roadDist,
        lat: deviceLocation.lat,
        lng: deviceLocation.lng,
      })
    }

    // 2. Add local landmark presets corresponding to the Gaushala's metropolitan territory
    sameCityHubs.forEach((hub) => {
      const roadDist = Math.max(
        3.5,
        calculateRoadDistanceKm(originLat, originLng, hub.lat, hub.lng),
      )
      list.push({
        name: `${hub.name}, ${hub.city}`,
        distanceKm: roadDist,
        lat: hub.lat,
        lng: hub.lng,
      })
    })

    if (list.length === 0) {
      list.push(
        {
          name: `${gosala.name} Environs (${gosala.area || nearestHub.city})`,
          distanceKm: 4.2,
          lat: originLat + 0.015,
          lng: originLng + 0.015,
        },
        {
          name: `Central Temple Courtyard, ${nearestHub.city}`,
          distanceKm: 8.5,
          lat: originLat + 0.025,
          lng: originLng + 0.025,
        },
      )
    }

    return list
  }, [
    gosala.lat,
    gosala.lng,
    gosala.name,
    gosala.area,
    deviceLocation.lat,
    deviceLocation.lng,
    deviceLocation.address,
    deviceLocation.city,
  ])

  const [step, setStep] = useState(0)
  const [selectedDate, setSelectedDate] = useState<Date>(() => new Date())
  const [slot, setSlot] = useState<string | null>(null)
  const [duration, setDuration] = useState(60)
  const [qty, setQty] = useState<Record<string, number>>({})
  const [includeCalfPair, setIncludeCalfPair] = useState(
    animal.type === "Cow & Calf",
  )
  const CALF_PAIR_ADDON_PRICE = 1300
  const isPairService =
    animal.type === "Cow & Calf" || (animal.type === "Cow" && includeCalfPair)
  const pairSurcharge =
    animal.type === "Cow" && includeCalfPair ? CALF_PAIR_ADDON_PRICE : 0
  const effectiveAnimalType: AnimalType = isPairService
    ? "Cow & Calf"
    : animal.type as AnimalType
  const effectiveAnimalName =
    animal.type === "Cow" && includeCalfPair
      ? `${animal.name} & Accompanying Baby Calf`
      : animal.name
  const [selectedLocIndex, setSelectedLocIndex] = useState<number | null>(0)
  const [houseFlatNo, setHouseFlatNo] = useState("")
  const [buildingName, setBuildingName] = useState("")
  const [streetArea, setStreetArea] = useState(
    () => venueOptions[0]?.name || "",
  )
  const [landmark, setLandmark] = useState("")
  const [cityPincode, setCityPincode] = useState(
    () => gosala.region || "Bengaluru - 560001",
  )
  const [address, setAddress] = useState(
    () => venueOptions[0]?.name || "Local Sanctuary Area",
  )
  const [distanceKm, setDistanceKm] = useState(
    () => venueOptions[0]?.distanceKm || 6.5,
  )
  const [venueLat, setVenueLat] = useState<number>(
    () => venueOptions[0]?.lat || deviceLocation.lat || 17.4582,
  )
  const [venueLng, setVenueLng] = useState<number>(
    () => venueOptions[0]?.lng || deviceLocation.lng || 78.3491,
  )
  const [hasUserEditedAddress, setHasUserEditedAddress] = useState(false)
  // Where the user dropped the pin; added to the address so the team can open it in a map app
  const pinRef = useRef<{ lat: number; lng: number } | null>(null)

  // Initialize only once on mount if not yet edited by user
  useEffect(() => {
    if (
      !hasUserEditedAddress &&
      venueOptions.length > 0 &&
      address === "Local Sanctuary Area"
    ) {
      const defaultName = venueOptions[0].name
      setAddress(defaultName)
      setStreetArea(defaultName)
      setDistanceKm(venueOptions[0].distanceKm)
    }
  }, [venueOptions, hasUserEditedAddress, address])
  const [payMethod, setPayMethod] = useState<"upi" | "card" | "netbanking">(
    "upi",
  )
  const [payingStep, setPayingStep] = useState<string | null>(null)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [holdSecs, setHoldSecs] = useState(300) // 5 minutes temporary slot hold
  const [photoInspectorOpen, setPhotoInspectorOpen] = useState(false)
  const [inspectorCategory, setInspectorCategory] =
    useState<"animal" | "shelter">("animal")

  const animalPhotos = useMemo(() => {
    const valid = (animal.photos || []).filter(
      (p) => typeof p === "string" && p.trim().length > 0,
    )
    if (valid.length > 0) return valid
    return [getAnimalPhoto(animal)]
  }, [animal])

  const shelterPhotos = useMemo(() => {
    if (gosala && (gosala as any).photos && (gosala as any).photos.length > 0) {
      return (gosala as any).photos as string[]
    }
    if (gosala && gosala.photo) {
      return [gosala.photo]
    }
    return [getAnimalPhoto(animal)]
  }, [gosala, animal])

  // Backend certified pricing and availability states
  const [backendPricing, setBackendPricing] = useState<{
    base: number
    extraTime: number
    transport: number
    addons: number
    tax: number
    discount: number
    total: number
    commission: number
    commissionPct: number
    taxPct: number
    distanceKm: number
    pairSurcharge: number
    freeKmSnapshot: number
    perKmSnapshot: number
    extraUnitRateSnapshot: number
    chargeableKm: number
    quoteToken?: string
  } | null>(null)
  const quotedPairSurcharge = backendPricing?.pairSurcharge ?? pairSurcharge

  const [backendSlotChecks, setBackendSlotChecks] = useState<Record<string, {
    available: boolean
    status: string
    reason?: string
  }>>({})

  const [holdId, setHoldId] = useState<string | null>(null)
  const [holdError, setHoldError] = useState<string | null>(null)
  const [isHoldingSlot, setIsHoldingSlot] = useState(false)
  const [holdRetry, setHoldRetry] = useState(0)
  const [showInvoiceModal, setShowInvoiceModal] = useState(false)

  // Dynamically formatted date string (e.g., "4 Oct 2026")
  const selectedDateStr = useMemo(() => {
    return selectedDate.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    })
  }, [selectedDate])

  // Dynamically load add-ons/offerings from the Gaushala's inventory, or fallback to default offerings
  const dynamicAddons = useMemo(() => {
    const matchedGosala = storeGosalas?.find(
      (g) =>
        (gosala?.id && g.id === gosala.id) ||
        (gosala?.name && g.name?.toLowerCase().trim() === gosala.name?.toLowerCase().trim()) ||
        (animal?.gosala && g.name?.toLowerCase().trim() === animal.gosala?.toLowerCase().trim()),
    )

    const gaushalaItems =
      (gosala as any)?.items ||
      (gosala as any)?.metadata?.items ||
      matchedGosala?.items ||
      (matchedGosala as any)?.metadata?.items

    if (Array.isArray(gaushalaItems)) {
      return gaushalaItems
        .filter((item: any) => item.inStock !== false)
        .map((item: any) => ({
          id: item.id,
          name: item.name,
          desc: item.desc || "Gaushala sacred offering",
          price: item.price,
          maxQty: item.maxQty || 5,
          image: item.image || item.imageUrl,
          category: item.category,
        }))
    }
    return DEFAULT_GOSALA_OFFERINGS.map((item) => ({
      id: item.id,
      name: item.name,
      desc: item.desc,
      price: item.price,
      maxQty: item.maxQty || 5,
      image: item.image,
      category: item.category,
    }))
  }, [gosala, animal, storeGosalas])

  // Dynamic extra-time calculation based on Super Admin pricingConfig
  const durationOptions = useMemo(() => {
    return [
      { min: 60, label: "60 min", extra: 0, tag: "Included (Standard)" },
      {
        min: 90,
        label: "90 min",
        extra:
          Math.ceil(30 / pricingConfig.extraUnitMin) *
          pricingConfig.extraUnitRate,
        tag: `+30 min (+${inr(pricingConfig.extraUnitRate)})`,
      },
      {
        min: 120,
        label: "120 min",
        extra:
          Math.ceil(60 / pricingConfig.extraUnitMin) *
          pricingConfig.extraUnitRate,
        tag: `+60 min (+${inr(pricingConfig.extraUnitRate * 2)})`,
      },
      {
        min: 180,
        label: "180 min",
        extra:
          Math.ceil(120 / pricingConfig.extraUnitMin) *
          pricingConfig.extraUnitRate,
        tag: `+120 min (+${inr(pricingConfig.extraUnitRate * 4)})`,
      },
    ]
  }, [pricingConfig])

  const dur =
    durationOptions.find((d) => d.min === duration) || durationOptions[0]
  const addonTotal =
    dynamicAddons.reduce((a, x) => a + (qty[x.id] || 0) * x.price, 0) +
    pairSurcharge

  const selectedAddonItems = useMemo(() => {
    return dynamicAddons
      .filter((x) => (qty[x.id] || 0) > 0)
      .map((x) => ({
        id: x.id,
        name: x.name,
        qty: qty[x.id] || 1,
        price: x.price,
        total: (qty[x.id] || 1) * x.price,
        image: x.image,
        category: x.category,
      }))
  }, [dynamicAddons, qty])

  const effectiveTaxPct =
    gosala.taxTreatment === "section_80g_exempt"
      ? 0
      : gosala.taxTreatment === "reduced_charity_gst"
        ? 5
        : gosala.customTaxPct !== undefined
          ? gosala.customTaxPct
          : pricingConfig.taxPct

  // Real-time backend pricing engine call
  useEffect(() => {
    let active = true
    setBackendPricing(null)
    api
      .calculatePrice({
        animal: animal.name,
        durationMin: duration,
        destinationLat: pinRef.current?.lat ?? venueLat,
        destinationLng: pinRef.current?.lng ?? venueLng,
        gosalaId: gosala.id,
        gosala: gosala.name,
        selectedAddons: selectedAddonItems.map(({ id, qty }) => ({ id, qty })),
        pairService: animal.type === "Cow" && includeCalfPair,
      })
      .then((res) => {
        if (active && res) {
          setBackendPricing(res)
        }
      })
      .catch((err) => {
        console.warn("Backend pricing calculation fallback:", err)
      })
    return () => {
      active = false
    }
  }, [
    duration,
    venueLat,
    venueLng,
    selectedAddonItems,
    includeCalfPair,
    gosala.id,
    gosala.name,
  ])

  // Real-time backend slot availability check
  useEffect(() => {
    let active = true
    async function loadSlotAvailability() {
      const checks: Record<string, {
        available: boolean
        status: string
        reason?: string
      }> = {}
      await Promise.all(
        standardSlots.map(async (time) => {
          try {
            const res = await api.getAvailability(
              animal.id ?? animal.name,
              selectedDateStr,
              time,
              duration,
              gosala.name,
            )
            if (res) checks[time] = res
          } catch {
            checks[time] = { available: false, status: "Blocked", reason: "Availability could not be verified" }
          }
        }),
      )
      if (active) setBackendSlotChecks(checks)
    }
    loadSlotAvailability()
    return () => {
      active = false
    }
  }, [animal.id, animal.name, gosala.name, selectedDateStr, duration])

  // Slot availability check combining backend checks with local welfare rules
  const evaluatedSlots = useMemo(() => {
    return standardSlots.map((time) => {
      const localCheck = checkAnimalAvailability(
        animal.name,
        selectedDateStr,
        time,
        duration,
      )
      const backendCheck = backendSlotChecks[time]
      if (backendCheck) {
        return {
          time,
          available: backendCheck.available,
          status: backendCheck.status as any,
          reason: backendCheck.reason || localCheck.reason,
        }
      }
      return {
        time,
        available: false,
        status: "Blocked" as const,
        reason: "Checking availability",
      }
    })
  }, [
    animal.name,
    selectedDateStr,
    duration,
    checkAnimalAvailability,
    backendSlotChecks,
  ])

  // Server-certified derived calculations
  const chargeableKm = backendPricing
    ? backendPricing.chargeableKm
    : Math.max(0, distanceKm - pricingConfig.freeKm)
  const transport = backendPricing
    ? backendPricing.transport
    : Math.round((chargeableKm * pricingConfig.perKm) / 10) * 10
  const extraTime = backendPricing ? backendPricing.extraTime : dur.extra

  const tax = backendPricing
    ? backendPricing.tax
    : Math.round(
        ((animal.price + extraTime + transport + addonTotal) *
          effectiveTaxPct) /
          100,
      )
  const total = backendPricing
    ? backendPricing.total
    : animal.price + extraTime + transport + addonTotal + tax

  // Atomic server-side slot hold on Step 5 (Payment & Checkout)
  useEffect(() => {
    if (step !== 5 || !slot) return
    let active = true
    setIsHoldingSlot(true)
    setHoldError(null)
    setHoldId(null)
    setPaymentError(null)

    const attempt = () =>
      api.holdSlot({
        animal: animal.id ?? animal.name,
        gosala: gosala.name,
        date: selectedDateStr,
        start: slot,
        durationMin: duration,
        customerName: devoteeName,
      })

    // A 409 means the slot is genuinely taken; anything else (timeout, network) is retried once.
    attempt()
      .catch((err) => {
        if (/\b409\b/.test(String(err?.message))) throw err
        return new Promise<Awaited<ReturnType<typeof attempt>>>(
          (resolve, reject) =>
            setTimeout(() => attempt().then(resolve, reject), 800),
        )
      })
      .then((res) => {
        if (!active) return
        if (res.success && res.hold) {
          setHoldId(res.hold.id)
          setHoldError(null)
          setHoldSecs(300)
        } else {
          setHoldError(
            res.reason ||
              "This time slot is temporarily held by another devotee. Please select another slot.",
          )
        }
      })
      .catch((err) => {
        if (active) {
          console.warn("Slot hold error:", err)
          setHoldError(
            /\b409\b/.test(String(err?.message))
              ? "This time slot was just taken by another devotee. Please select another slot."
              : "We could not secure this slot right now. Tap Try again, or pick another slot.",
          )
        }
      })
      .finally(() => {
        if (active) setIsHoldingSlot(false)
      })

    return () => {
      active = false
    }
  }, [
    step,
    slot,
    animal.name,
    selectedDateStr,
    duration,
    devoteeName,
    holdRetry,
  ])

  // Hold timer countdown in step 5
  useEffect(() => {
    if (step !== 5) return
    const timer = setInterval(() => {
      setHoldSecs((s) => (s > 0 ? s - 1 : 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [step])

  const formatHoldTime = (s: number) => {
    const m = Math.floor(s / 60)
    const sec = s % 60
    return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
  }

  const handleClose = () => {
    if (holdId) {
      api.releaseHold(holdId).catch(() => {})
    }
    onClose()
  }

  const canNext = useMemo(() => {
    if (step === 0) return !!selectedDate
    if (step === 1) return !!slot
    if (step === 4) return Boolean(address && address.trim().length > 3)
    return true
  }, [step, selectedDate, slot, address])

  const updateAddressFields = (
    flat: string,
    bld: string,
    street: string,
    mark: string,
    city: string,
    overrideCoords?: { lat: number; lng: number } | null,
  ) => {
    setHouseFlatNo(flat)
    setBuildingName(bld)
    setStreetArea(street)
    setLandmark(mark)
    setCityPincode(city)
    setHasUserEditedAddress(true)
    const coords = overrideCoords !== undefined ? overrideCoords : (pinRef.current || (venueLat && venueLng ? { lat: venueLat, lng: venueLng } : null))
    const parts = [
      flat ? `Flat/House: ${flat}` : "",
      bld,
      street,
      mark ? `Landmark: ${mark}` : "",
      city,
      coords
        ? `Map: https://www.google.com/maps?q=${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}`
        : "",
    ].filter(Boolean)
    setAddress(parts.join(", "))
  }

  const handleClearAddress = () => {
    setHouseFlatNo("")
    setBuildingName("")
    setStreetArea("")
    setLandmark("")
    setCityPincode("")
    setAddress("")
    pinRef.current = null
    setSelectedLocIndex(null)
    setHasUserEditedAddress(true)
  }

  const handleMapPick = (place: PickedPlace) => {
    // 1. Pointed location is saved directly as the official coordinates
    pinRef.current = { lat: place.lat, lng: place.lng }
    setVenueLat(place.lat)
    setVenueLng(place.lng)

    // 2. Recalculate road distance based on user's exact pinned location on the map
    const originLat = gosala.latitude || 17.4401
    const originLng = gosala.longitude || 78.3489
    const roadDist = Math.max(
      1.5,
      calculateRoadDistanceKm(originLat, originLng, place.lat, place.lng),
    )
    setDistanceKm(roadDist)
    setSelectedLocIndex(null)

    // 3. Update structured address with coordinates embedded
    updateAddressFields(
      houseFlatNo,
      place.building || buildingName,
      place.street || streetArea,
      landmark,
      place.cityPincode || cityPincode,
      { lat: place.lat, lng: place.lng },
    )
  }

  const handleUseGps = () => {
    setHasUserEditedAddress(true)
    if (deviceLocation.lat && deviceLocation.lng) {
      setVenueLat(deviceLocation.lat)
      setVenueLng(deviceLocation.lng)
      pinRef.current = { lat: deviceLocation.lat, lng: deviceLocation.lng }
      const originLat = gosala.latitude || 17.4401
      const originLng = gosala.longitude || 78.3489
      const roadDist = Math.max(
        1.5,
        calculateRoadDistanceKm(originLat, originLng, deviceLocation.lat, deviceLocation.lng),
      )
      setDistanceKm(roadDist)
    }
    const detectedCity = deviceLocation.city || gosala.region || "Local Area"
    const detectedStreet = deviceLocation.address || "Devotee Live Location"
    updateAddressFields(
      houseFlatNo,
      buildingName,
      detectedStreet,
      landmark,
      detectedCity,
      deviceLocation.lat && deviceLocation.lng ? { lat: deviceLocation.lat, lng: deviceLocation.lng } : undefined,
    )
  }

  const calculateEndTime = (startTime: string, durMin: number) => {
    const [h, m] = startTime.split(":").map(Number)
    const totalMin = h * 60 + m + durMin
    const endH = Math.floor(totalMin / 60)
    const endM = totalMin % 60
    return `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`
  }

  const endTime = slot ? calculateEndTime(slot, duration) : ""

  const handleSelectLocation = (idx: number) => {
    setSelectedLocIndex(idx)
    setHasUserEditedAddress(true)
    const venue = venueOptions[idx]
    if (venue) {
      if ((venue as any).lat && (venue as any).lng) {
        setVenueLat((venue as any).lat)
        setVenueLng((venue as any).lng)
        pinRef.current = { lat: (venue as any).lat, lng: (venue as any).lng }
      }
      updateAddressFields(
        houseFlatNo,
        buildingName,
        venue.name,
        landmark,
        cityPincode,
        (venue as any).lat && (venue as any).lng ? { lat: (venue as any).lat, lng: (venue as any).lng } : undefined,
      )
      setDistanceKm(venue.distanceKm)
    }
  }

  const effectivePointedLat = pinRef.current?.lat ?? venueLat
  const effectivePointedLng = pinRef.current?.lng ?? venueLng

  const buildSummary = (): import("../CustomerApp").BookingSummary => ({
    animal: `${effectiveAnimalName} · ${effectiveAnimalType}`,
    animalName: effectiveAnimalName,
    animalType: effectiveAnimalType,
    gosala: gosala.name,
    date: selectedDateStr,
    time: `${slot} – ${endTime}`,
    start: slot!,
    end: endTime,
    durationMin: duration,
    address,
    distanceKm: backendPricing?.distanceKm ?? distanceKm,
    customerLat: effectivePointedLat,
    customerLng: effectivePointedLng,
    selectedAddons: selectedAddonItems,
    pairSurcharge: quotedPairSurcharge,
    base: backendPricing?.base ?? animal.price,
    extraTime: backendPricing?.extraTime ?? extraTime,
    transport: backendPricing?.transport ?? transport,
    addons: backendPricing?.addons ?? addonTotal,
    tax: backendPricing?.tax ?? tax,
    taxPct: backendPricing?.taxPct ?? effectiveTaxPct,
    total: backendPricing?.total ?? total,
    holdId: holdId || undefined,
    freeKmSnapshot: backendPricing?.freeKmSnapshot ?? pricingConfig.freeKm,
    perKmSnapshot: backendPricing?.perKmSnapshot ?? pricingConfig.perKm,
    extraUnitRateSnapshot:
      backendPricing?.extraUnitRateSnapshot ?? pricingConfig.extraUnitRate,
    commissionSnapshot: backendPricing?.commission,
    quoteToken: backendPricing?.quoteToken,
    commissionPct:
      backendPricing?.commissionPct ??
      (gosala.customCommissionPct !== undefined
        ? gosala.customCommissionPct
        : pricingConfig.commissionPct),
  })

  const pay = async () => {
    setPaymentError(null)
    if (holdError) {
      setPaymentError(holdError)
      return
    }
    if (isHoldingSlot) {
      setPaymentError(
        "Please wait while this slot hold is secured before continuing.",
      )
      return
    }
    if (!holdId || holdSecs <= 0) {
      setPaymentError(
        "Your slot hold is missing or expired. Please return to the time step and choose a slot again.",
      )
      return
    }
    if (!backendPricing?.quoteToken) {
      setPaymentError(
        "A current pricing quote is unavailable. Please wait for pricing to load and try again.",
      )
      return
    }

    let proof: RazorpayProof | null = null
    try {
      setPayingStep("Creating secure payment order…")
      const order = await api.createRazorpayOrder({
        quoteToken: backendPricing.quoteToken,
        holdId,
      })

      // In development or when using synthetic keys, complete with verified test HMAC proof
      if (
        order.isSynthetic ||
        order.orderId?.startsWith("order_test_") ||
        !order.keyId ||
        order.keyId.includes("synthetic")
      ) {
        setPayingStep("Verifying seva payment…")
        proof = await api.createSyntheticPaymentProof({
          orderId: order.orderId,
          amountPaise: order.amountPaise,
        })
      } else {
        await loadRazorpayCheckout()
        setPayingStep("Waiting for payment in Razorpay…")
        proof = await new Promise<RazorpayProof>((resolve, reject) => {
          const rzp = new (window as any).Razorpay({
            key: order.keyId,
            order_id: order.orderId,
            amount: order.amountPaise,
            currency: order.currency,
            name: "GOMAA",
            description: `${effectiveAnimalName} · ${gosala.name}`,
            prefill: {
              name: devoteeName,
              email: authUser?.email || undefined,
              contact: authUser?.phone || undefined,
            },
            theme: { color: "#C2621B" },
            modal: { ondismiss: () => reject(new Error("PAYMENT_CANCELLED")) },
            handler: (r: any) =>
              resolve({
                paymentId: r.razorpay_payment_id,
                orderId: r.razorpay_order_id,
                signature: r.razorpay_signature,
                amountPaise: order.amountPaise,
              }),
          })
          rzp.on("payment.failed", (r: any) =>
            reject(new Error(r?.error?.description || "Payment failed")),
          )
          rzp.open()
        })
      }

      setPayingStep("Confirming your booking…")
      await onPlace(buildSummary(), proof)
      setPayingStep(null)
      setDone(true)
    } catch (err: any) {
      setPayingStep(null)
      if (err?.message === "PAYMENT_CANCELLED") {
        setPaymentError(
          "Payment was cancelled. You have not been charged. Tap Pay to try again.",
        )
      } else if (proof) {
        // Money was taken but the booking was refused: tell the customer exactly what to quote
        setPaymentError(
          `Your payment (${proof.paymentId}) was received, but we could not confirm the booking: ${err?.message || "unknown error"}. Please contact support with this payment ID. Do not pay again.`,
        )
      } else {
        setPaymentError(
          err?.message || "Payment could not be started. Please try again.",
        )
      }
    } finally {
      setPayingStep(null)
    }
  }

  if (done) {
    return (
      <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4 sm:p-6 overflow-y-auto">
        <div className="w-full max-w-[460px] bg-paper rounded-xl border border-line shadow-2xl p-5 sm:p-6 text-center my-auto">
          <div className="h-14 w-14 rounded-full bg-emerald-100 text-emerald-800 grid place-items-center mx-auto shadow-2xs">
            <Check size={28} className="text-emerald-700" />
          </div>
          <h2 className="font-serif text-[22px] font-semibold text-ink mt-3.5">
            Payment verified
          </h2>
          <p className="text-[12.5px] text-ink-soft mt-1 leading-relaxed">
            Your seva contribution has been safely secured in escrow. Your booking dossier is now with the Gaushala Manager for pre-dispatch review.
          </p>

          <div className="mt-4 rounded-lg border border-line bg-card p-4 text-left space-y-2.5 text-[12.5px]">
            {/* Core Booking Parameters */}
            <div className="space-y-1.5 pb-2.5 border-b border-line">
              <div className="flex justify-between">
                <span className="text-ink-faint">Service Category</span>
                <span className="text-ink font-semibold text-right">
                  {effectiveAnimalType === "Cow & Calf"
                    ? "Gau-Vatsa Jodi Seva (Mother & Calf Pair)"
                    : `${effectiveAnimalType} Seva`}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">Sacred Bovine</span>
                <span className="text-ink font-semibold text-right">{effectiveAnimalName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">Home Sanctuary Base</span>
                <span className="text-ink font-semibold text-right">{gosala.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">Auspicious Date &amp; Muhurat</span>
                <span className="text-ink font-semibold text-right font-mono">
                  {selectedDateStr} · {slot} – {endTime}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-faint">Altar Venue Address</span>
                <span className="text-ink font-medium text-right max-w-[240px] truncate" title={address}>
                  {address}
                </span>
              </div>
              <div className="flex justify-between items-center text-[11px] pt-0.5">
                <span className="text-ink-faint">GPS Pinpoint Coordinates</span>
                <a
                  href={`https://www.google.com/maps/search/?api=1&query=${effectivePointedLat},${effectivePointedLng}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-forest hover:underline font-mono font-semibold inline-flex items-center gap-1"
                >
                  📍 {effectivePointedLat.toFixed(4)}° N, {effectivePointedLng.toFixed(4)}° E ↗
                </a>
              </div>
            </div>

            {/* Itemized Financial & Add-ons Breakdown */}
            <div className="space-y-1.5 pt-1">
              <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint font-bold">
                Itemized Seva &amp; Add-ons Breakdown
              </div>
              <div className="flex justify-between text-ink-soft">
                <span>Base Booking Fare (60 min)</span>
                <span className="font-mono tabular">{inr(backendPricing?.base ?? animal.price)}</span>
              </div>
              {quotedPairSurcharge > 0 && (
                <div className="flex justify-between text-amber-900 font-medium text-[12px]">
                  <span>Accompanying Baby Calf Seva (Gau-Vatsa Jodi)</span>
                  <span className="font-mono tabular">+{inr(quotedPairSurcharge)}</span>
                </div>
              )}
              {extraTime > 0 && (
                <div className="flex justify-between text-ink-soft">
                  <span>Extra Puja Time ({duration - 60} min)</span>
                  <span className="font-mono tabular">+{inr(extraTime)}</span>
                </div>
              )}
              <div className="flex justify-between text-ink-soft">
                <span>Transport ({chargeableKm.toFixed(1)} km chargeable)</span>
                <span className="font-mono tabular">+{inr(transport)}</span>
              </div>

              {/* Selected Add-ons Itemization */}
              {selectedAddonItems.length > 0 && (
                <div className="bg-paper/70 rounded-lg p-2.5 border border-line/60 space-y-1.5 my-1.5">
                  <div className="text-[11px] font-semibold text-ink mb-1 flex items-center justify-between">
                    <span>Selected Sacred Offerings ({selectedAddonItems.length}):</span>
                    <span className="font-mono text-[10px] text-ink-faint uppercase">Itemized</span>
                  </div>
                  {selectedAddonItems.map((item) => (
                    <div
                      key={item.id}
                      className="flex justify-between items-center text-[11.5px] text-ink-soft py-0.5"
                    >
                      <div className="flex items-center gap-2 min-w-0 pr-2">
                        <img
                          src={getOfferingImage(item)}
                          alt=""
                          className="w-6 h-6 rounded object-cover border border-line/60 shrink-0 shadow-2xs"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src =
                              DEFAULT_OFFERING_FALLBACK_IMAGE
                          }}
                        />
                        <span className="truncate">
                          {item.name}{" "}
                          <span className="font-mono text-ink-faint">
                            × {item.qty}
                          </span>
                        </span>
                      </div>
                      <span className="font-mono font-medium text-ink tabular shrink-0">
                        +{inr(item.total)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex justify-between text-ink-soft">
                <span>
                  {effectiveTaxPct === 0
                    ? "GST / Tax (Section 80G Exempt: 0%)"
                    : `GST / Tax (${effectiveTaxPct}%)`}
                </span>
                <span className="font-mono tabular">+{inr(tax)}</span>
              </div>
            </div>

            {/* Total Paid Row */}
            <div className="pt-2 border-t border-line flex justify-between items-center">
              <div>
                <span className="font-serif text-[15px] font-semibold text-ink block">
                  Total Amount Paid
                </span>
                <span className="text-[10px] text-emerald-800 font-mono flex items-center gap-1 font-semibold">
                  <Check size={11} /> Escrow Verified via Gateway
                </span>
              </div>
              <span className="font-mono text-[18px] font-bold text-ink tabular">
                {inr(total)}
              </span>
            </div>
          </div>

          <div className="mt-4 space-y-2">
            <button
              type="button"
              onClick={() => setShowInvoiceModal(true)}
              className="w-full inline-flex items-center justify-center gap-2 bg-paper-deep text-ink border border-line rounded-md py-2.5 text-[13px] font-semibold hover:bg-line transition-colors shadow-2xs cursor-pointer"
            >
              <FileText size={15} className="text-saffron-deep" /> View &amp; Print Official Tax Invoice
            </button>
            <button
              type="button"
              onClick={onComplete}
              className="w-full bg-saffron text-white rounded-md py-2.5 text-[13.5px] font-semibold hover:bg-saffron-deep transition-colors shadow-xs cursor-pointer"
            >
              View My Booking &amp; Live Tracking →
            </button>
          </div>
        </div>

        {showInvoiceModal && (
          <SevaTaxInvoiceModal
            booking={buildSummary()}
            isOpen={showInvoiceModal}
            onClose={() => setShowInvoiceModal(false)}
          />
        )}
      </div>
    )
  }

  return (
    <div className="fixed inset-0 z-50 bg-paper lg:bg-black/55 lg:backdrop-blur-sm flex justify-center lg:items-center lg:p-6">
      <div className="w-full max-w-[440px] lg:max-w-[760px] lg:h-[min(820px,92vh)] flex flex-col bg-paper lg:rounded-xl lg:border lg:border-line lg:shadow-2xl lg:overflow-hidden">
        {/* Header + progress */}
        <div className="px-4 lg:px-8 pt-4 lg:pt-5 pb-3 border-b border-line bg-card">
          <div className="flex items-center gap-2">
            <button
              onClick={step === 0 ? handleClose : () => setStep((s) => s - 1)}
              className="text-ink-soft hover:text-ink -ml-1 p-1"
              aria-label="Back"
            >
              {step === 0 ? <X size={20} /> : <ChevronLeft size={20} />}
            </button>
            <div className="min-w-0">
              <div className="font-serif text-[15px] text-ink leading-tight">
                Book {animal.name}
              </div>
              <div className="text-[11px] text-ink-faint truncate">
                {gosala.name}
              </div>
            </div>
            <span className="ml-auto font-mono text-[11px] text-ink-faint">
              {step + 1}/{steps.length}
            </span>
            {step > 0 && (
              <button
                onClick={handleClose}
                className="text-ink-faint hover:text-ink p-1 ml-1"
                aria-label="Cancel and Close"
              >
                <X size={18} />
              </button>
            )}
          </div>
          <div className="flex gap-1 mt-3">
            {steps.map((_, i) => (
              <div
                key={i}
                className={`h-1 flex-1 rounded-full transition-colors ${
                  i <= step ? "bg-saffron" : "bg-paper-deep"
                }`}
              />
            ))}
          </div>
        </div>

        {/* Photo Transparency & Inspection Quick Bar */}
        <div className="mx-4 lg:mx-8 mt-2.5 p-2 rounded-md bg-paper-deep/80 border border-line flex items-center justify-between gap-2 text-[12px]">
          <div className="flex items-center gap-2 overflow-hidden">
            <div className="flex -space-x-1.5 shrink-0">
              <img
                src={animalPhotos[0]}
                alt={animal.name}
                className="w-7 h-7 rounded-full object-cover ring-2 ring-card shadow-xs cursor-pointer hover:scale-105 transition"
                onClick={() => {
                  setInspectorCategory("animal")
                  setPhotoInspectorOpen(true)
                }}
              />
              <img
                src={shelterPhotos[0]}
                alt={gosala.name}
                className="w-7 h-7 rounded-full object-cover ring-2 ring-card shadow-xs cursor-pointer hover:scale-105 transition"
                onClick={() => {
                  setInspectorCategory("shelter")
                  setPhotoInspectorOpen(true)
                }}
              />
            </div>
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-ink truncate">
                {animal.name} · {gosala.name}
              </div>
              <div className="text-[10px] text-ink-faint flex items-center gap-1.5 font-mono">
                <span>🐄 {animalPhotos.length} cow photos</span>
                <span>·</span>
                <span>🏛️ {shelterPhotos.length} shelter photos</span>
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setInspectorCategory("animal")
              setPhotoInspectorOpen(true)
            }}
            className="px-2.5 py-1 rounded bg-card hover:bg-paper-light border border-line text-[11px] font-medium text-saffron-deep hover:text-saffron shrink-0 transition flex items-center gap-1 cursor-pointer shadow-2xs"
          >
            <Camera size={12} />
            <span>Photos</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 lg:px-8 lg:py-6">
          <h2 className="font-serif text-[20px] lg:text-[24px] text-ink mb-4">
            {steps[step]}
          </h2>

          {step === 0 && (
            <div className="rounded-sm border border-line bg-card p-4">
              <Calendar
                selectedDate={selectedDate}
                onSelect={setSelectedDate}
              />
              <p className="text-[11.5px] text-ink-faint mt-3 pt-3 border-t border-line">
                Availability is checked live for {animal.name} on the selected
                date ({selectedDateStr}).
              </p>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2.5">
                {evaluatedSlots.map((s) => {
                  const isSelected = slot === s.time
                  const isAvailable = s.available
                  const isBooked = s.status === "Booked"
                  const isBuffer = s.status === "Buffer"
                  const isBlocked = s.status === "Blocked"

                  return (
                    <button
                      key={s.time}
                      disabled={!isAvailable}
                      onClick={() => setSlot(s.time)}
                      title={s.reason}
                      className={`rounded-sm border p-3 text-left transition-colors relative ${
                        isSelected
                          ? "border-saffron bg-saffron-soft ring-2 ring-saffron/20"
                          : isAvailable
                            ? "border-line bg-card hover:border-saffron/60 cursor-pointer"
                            : "border-line bg-paper-deep/60 opacity-60 cursor-not-allowed"
                      }`}
                    >
                      <div
                        className={`font-mono text-[14px] tabular ${
                          isAvailable
                            ? "text-ink font-medium"
                            : "text-ink-faint line-through"
                        }`}
                      >
                        {s.time}
                      </div>
                      <div className="flex items-center gap-1 mt-1">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            isAvailable
                              ? "bg-ok"
                              : isBooked
                                ? "bg-saffron"
                                : isBuffer
                                  ? "bg-warn"
                                  : "bg-ink-faint"
                          }`}
                        />
                        <span
                          className={`text-[10.5px] font-medium ${
                            isAvailable
                              ? "text-ok"
                              : isBooked
                                ? "text-saffron-deep font-semibold"
                                : isBuffer
                                  ? "text-warn"
                                  : "text-ink-faint"
                          }`}
                        >
                          {s.status}
                        </span>
                      </div>
                      {s.reason && !isAvailable && (
                        <div className="text-[9.5px] text-ink-faint truncate mt-0.5">
                          {s.reason}
                        </div>
                      )}
                    </button>
                  )
                })}
              </div>
              <div className="p-3 bg-paper-deep rounded-sm border border-line text-[11px] text-ink-faint flex items-center gap-2">
                <ShieldCheck size={14} className="text-saffron shrink-0" />
                <span>
                  Availability = Animal ({animal.name}) + Date (
                  {selectedDateStr}) + Slot duration. Overlapping bookings are
                  prevented automatically.
                </span>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-2.5">
              {durationOptions.map((d) => (
                <button
                  key={d.min}
                  onClick={() => setDuration(d.min)}
                  className={`w-full flex items-center gap-3 rounded-sm border p-4 transition-colors ${
                    duration === d.min
                      ? "border-saffron bg-saffron-soft ring-1 ring-saffron"
                      : "border-line bg-card hover:border-line-strong"
                  }`}
                >
                  <Clock
                    size={18}
                    className={
                      duration === d.min ? "text-saffron" : "text-ink-faint"
                    }
                  />
                  <div className="text-left">
                    <div className="text-[14px] text-ink font-medium">
                      {d.label}
                    </div>
                    <div className="text-[11px] text-ink-faint">{d.tag}</div>
                  </div>
                  <div className="ml-auto font-mono text-[13px] text-ink tabular font-medium">
                    {d.extra === 0 ? "Included" : `+${inr(d.extra)}`}
                  </div>
                </button>
              ))}
              <p className="text-[11.5px] text-ink-faint px-1">
                First 60 minutes included. Extra time billed at{" "}
                {inr(pricingConfig.extraUnitRate)} /{" "}
                {pricingConfig.extraUnitMin} min.
              </p>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              {/* Mother Cow & Calf Pair (Gau-Vatsa Jodi) Upgrade */}
              {animal.type === "Cow" && (
                <div
                  className={`p-3.5 rounded-sm border transition-all ${
                    includeCalfPair
                      ? "bg-amber-50/80 border-amber-300 ring-1 ring-amber-400"
                      : "bg-card border-line hover:border-line-strong"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-serif text-[14.5px] font-semibold text-ink">
                          Gau-Vatsa Jodi Seva · Cow & Calf Joint Booking
                        </span>
                        <span className="text-[10px] font-semibold px-2 py-0.2 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                          Single-Time Joint Seva
                        </span>
                      </div>
                      <p className="text-[11.5px] text-ink-soft mt-1 leading-relaxed">
                        Bring the accompanying baby calf along with{" "}
                        {animal.name} for sacred Mother-Calf puja & blessings at
                        your doorstep. Both bovines arrive together.
                      </p>
                      <div className="font-mono text-[12.5px] text-amber-900 font-bold mt-1.5 flex items-center gap-1.5">
                        <span>+{inr(CALF_PAIR_ADDON_PRICE)}</span>
                        <span className="text-[11px] text-ink-faint font-normal font-sans">
                          (Accompanying calf transport & attendant included)
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIncludeCalfPair(!includeCalfPair)}
                      className={`shrink-0 px-3 py-1.5 rounded-sm text-[12px] font-medium transition cursor-pointer shadow-2xs ${
                        includeCalfPair
                          ? "bg-amber-600 text-white hover:bg-amber-700"
                          : "bg-paper text-ink border border-line hover:border-line-strong hover:bg-paper-deep"
                      }`}
                    >
                      {includeCalfPair
                        ? "✓ Pair Selected"
                        : "+ Add Calf (Jodi)"}
                    </button>
                  </div>
                </div>
              )}

              {animal.type === "Cow & Calf" && (
                <div className="p-3.5 rounded-sm border border-amber-300 bg-amber-50/70">
                  <div className="flex items-center gap-2">
                    <Sparkles size={16} className="text-amber-700" />
                    <span className="font-serif text-[14.5px] font-semibold text-ink">
                      Sacred Gau-Vatsa Jodi Seva Included
                    </span>
                  </div>
                  <p className="text-[11.5px] text-ink-soft mt-1 leading-relaxed">
                    This booking includes both the Mother Cow and her nursing
                    Calf together for a single-time holistic Vedic blessing
                    ceremony.
                  </p>
                </div>
              )}

              {animal.type === "Buffalo" && (
                <div className="p-3.5 rounded-sm border border-indigo-200 bg-indigo-50/50">
                  <div className="flex items-center gap-2">
                    <Sparkles size={15} className="text-indigo-700" />
                    <span className="font-serif text-[14.5px] font-semibold text-ink">
                      Indigenous Sacred Buffalo (Mahishi Seva)
                    </span>
                  </div>
                  <p className="text-[11.5px] text-ink-soft mt-0.5 leading-relaxed">
                    Doorstep darshan and Gau Gras feeding for revered indigenous
                    buffalo breed with trained attendant.
                  </p>
                </div>
              )}

              <div className="space-y-3">
                {dynamicAddons.map((a) => {
                  const q = qty[a.id] || 0
                  const photoSrc = getOfferingImage(a)
                  return (
                    <div
                      key={a.id}
                      className="flex items-center gap-3.5 rounded-lg border border-line bg-card p-3 hover:border-forest/40 transition shadow-2xs group"
                    >
                      {/* Photo Thumbnail */}
                      <div className="h-16 w-16 sm:h-20 sm:w-20 rounded-md overflow-hidden bg-paper-deep border border-line/70 shrink-0 relative">
                        <img
                          src={photoSrc}
                          alt={a.name}
                          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
                          onError={(e) => {
                            (e.currentTarget as HTMLImageElement).src =
                              DEFAULT_OFFERING_FALLBACK_IMAGE
                          }}
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="text-[14px] text-ink font-semibold">
                          {a.name}
                        </div>
                        <div className="text-[11.5px] text-ink-faint line-clamp-2 mt-0.5 leading-snug">
                          {a.desc}
                        </div>
                        <div className="font-mono text-[13px] text-ink font-bold mt-1 tabular">
                          {inr(a.price)}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() =>
                            setQty((p) => ({
                              ...p,
                              [a.id]: Math.max(0, q - 1),
                            }))
                          }
                          disabled={q === 0}
                          className="h-8 w-8 grid place-items-center rounded-md border border-line text-ink-soft disabled:opacity-30 hover:bg-paper-deep transition cursor-pointer"
                          aria-label="Decrease"
                        >
                          <Minus size={14} />
                        </button>
                        <span className="font-mono text-[14px] font-bold w-5 text-center tabular text-ink">
                          {q}
                        </span>
                        <button
                          onClick={() =>
                            setQty((p) => ({
                              ...p,
                              [a.id]: Math.min(a.maxQty, q + 1),
                            }))
                          }
                          disabled={q >= a.maxQty}
                          className="h-8 w-8 grid place-items-center rounded-md bg-forest text-white disabled:opacity-30 hover:bg-forest-deep transition cursor-pointer shadow-2xs"
                          aria-label="Increase"
                        >
                          <Plus size={14} />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-4">
              {/* Header with Quick Actions: GPS & Clear */}
              <div className="flex items-center justify-between">
                <div>
                  <label className="font-mono text-[10.5px] uppercase tracking-wider text-ink-faint block">
                    Ceremony Delivery Location
                  </label>
                  <p className="text-[11.5px] text-ink-soft">
                    Shared with Admin, Manager & Driver for accurate navigation
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleUseGps}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-sm border border-saffron/40 bg-saffron-soft text-saffron-deep hover:bg-saffron hover:text-white transition-colors cursor-pointer"
                    title="Detect current device location"
                  >
                    <Crosshair size={12} />
                    <span>GPS</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearAddress}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-sm border border-line bg-card text-ink-soft hover:text-danger hover:border-danger/30 transition-colors cursor-pointer"
                    title="Clear address fields"
                  >
                    <Trash2 size={12} />
                    <span>Clear</span>
                  </button>
                </div>
              </div>

              {/* Search any place in India, or drop a pin on the map */}
              <AddressMapPicker near={[venueLat, venueLng]} onPick={handleMapPick} />

              {/* Landmark / Area Presets */}
              <div>
                <span className="text-[11px] font-medium text-ink-faint block mb-1.5">
                  Or choose a nearby hub area:
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {venueOptions.map((loc, idx) => (
                    <button
                      key={loc.name}
                      type="button"
                      onClick={() => handleSelectLocation(idx)}
                      className={`p-2.5 rounded-sm border text-left flex items-center justify-between text-[11.5px] transition-colors cursor-pointer ${
                        selectedLocIndex === idx
                          ? "border-saffron bg-saffron-soft font-medium text-ink shadow-2xs"
                          : "border-line bg-card text-ink-soft hover:border-line-strong hover:bg-paper"
                      }`}
                    >
                      <span className="flex items-center gap-1.5 min-w-0 flex-1 truncate">
                        <MapPin
                          size={13}
                          className={`shrink-0 ${
                            selectedLocIndex === idx
                              ? "text-saffron"
                              : "text-ink-faint"
                          }`}
                        />
                        <span className="truncate">{loc.name}</span>
                      </span>
                      <span className="font-mono tabular text-ink-faint shrink-0 ml-1 text-[10.5px]">
                        {loc.distanceKm} km
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Structured Address Entry Card */}
              <div className="rounded-sm border border-line bg-card p-3.5 space-y-3">
                <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint flex items-center justify-between">
                  <span>Structured Devotee Address</span>
                  <span className="text-forest text-[10.5px]">
                    ✓ Real-time Sync
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-ink-faint block mb-1">
                      House / Flat No.
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Flat 304, Tower B"
                      value={houseFlatNo}
                      onChange={(e) =>
                        updateAddressFields(
                          e.target.value,
                          buildingName,
                          streetArea,
                          landmark,
                          cityPincode,
                        )
                      }
                      className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-faint/60 outline-none focus:border-saffron"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-ink-faint block mb-1">
                      Building / Society
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Gokulam Enclave"
                      value={buildingName}
                      onChange={(e) =>
                        updateAddressFields(
                          houseFlatNo,
                          e.target.value,
                          streetArea,
                          landmark,
                          cityPincode,
                        )
                      }
                      className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-faint/60 outline-none focus:border-saffron"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[11px] text-ink-faint block mb-1">
                    Street / Road / Colony
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. 5th Main Road, Indiranagar"
                    value={streetArea}
                    onChange={(e) =>
                      updateAddressFields(
                        houseFlatNo,
                        buildingName,
                        e.target.value,
                        landmark,
                        cityPincode,
                      )
                    }
                    className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-faint/60 outline-none focus:border-saffron"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-ink-faint block mb-1">
                      Sacred Altar / Landmark
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Opp. Shiva Temple"
                      value={landmark}
                      onChange={(e) =>
                        updateAddressFields(
                          houseFlatNo,
                          buildingName,
                          streetArea,
                          e.target.value,
                          cityPincode,
                        )
                      }
                      className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-faint/60 outline-none focus:border-saffron"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-ink-faint block mb-1">
                      City & Pincode
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Bengaluru - 560038"
                      value={cityPincode}
                      onChange={(e) =>
                        updateAddressFields(
                          houseFlatNo,
                          buildingName,
                          streetArea,
                          landmark,
                          e.target.value,
                        )
                      }
                      className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-faint/60 outline-none focus:border-saffron"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[11px] text-ink-faint block mb-1">
                    Combined Service Address (Editable)
                  </label>
                  <textarea
                    value={address}
                    onChange={(e) => {
                      setAddress(e.target.value)
                      setHasUserEditedAddress(true)
                    }}
                    rows={2}
                    placeholder="Enter complete ceremony venue address..."
                    className="w-full bg-paper border border-line rounded px-2.5 py-1.5 text-[12.5px] text-ink outline-none focus:border-saffron focus:ring-1 focus:ring-saffron resize-none"
                  />
                </div>
              </div>

              {/* Distance & Transport Breakdown */}
              <div className="rounded-sm border border-line bg-card p-3.5 space-y-2 text-[12.5px]">
                <div className="flex justify-between">
                  <span className="text-ink-faint">Transit Distance</span>
                  <span className="font-mono text-ink tabular font-medium">
                    {(backendPricing?.distanceKm ?? distanceKm).toFixed(1)} km
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-faint">
                    Complimentary Allowance
                  </span>
                  <span className="font-mono text-ok tabular font-medium">
                    First {pricingConfig.freeKm} km (₹0)
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-faint">
                    Chargeable Distance ({chargeableKm.toFixed(1)} km ×{" "}
                    {inr(pricingConfig.perKm)}/km)
                  </span>
                  <span className="font-mono text-ink tabular font-semibold text-saffron-deep">
                    {inr(transport)}
                  </span>
                </div>
              </div>

              {!address.trim() && (
                <div className="p-2.5 rounded bg-warn-soft/60 border border-warn/30 text-warn text-[12px] flex items-center gap-2">
                  <AlertCircle size={14} className="shrink-0" />
                  <span>
                    Please provide a ceremony delivery address to proceed to
                    checkout.
                  </span>
                </div>
              )}
            </div>
          )}

          {step === 5 && (
            <div className="space-y-4">
              {/* Temporary slot hold banner */}
              {holdError ? (
                <div className="rounded-sm border border-danger/40 bg-danger-soft/60 p-3.5 flex items-start gap-2.5 text-[12.5px] text-danger">
                  <AlertCircle size={17} className="shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-[13px]">
                      Slot Temporarily Unavailable
                    </div>
                    <div className="mt-0.5 text-danger/90">{holdError}</div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                      <button
                        onClick={() => setHoldRetry((n) => n + 1)}
                        disabled={isHoldingSlot}
                        className="inline-flex items-center text-[12px] font-semibold underline cursor-pointer text-danger hover:text-danger/80 disabled:opacity-50"
                      >
                        Try again
                      </button>
                      <button
                        onClick={() => setStep(1)}
                        className="inline-flex items-center text-[12px] font-medium underline cursor-pointer text-danger hover:text-danger/80"
                      >
                        Choose another available slot →
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-sm border border-saffron/40 bg-saffron-soft/60 p-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Timer size={16} className="text-saffron animate-pulse" />
                    <span className="text-[12px] text-saffron-deep font-medium">
                      Temporary slot hold active
                    </span>
                  </div>
                  <span className="font-mono text-[13px] text-saffron-deep font-bold tabular">
                    {formatHoldTime(holdSecs)}
                  </span>
                </div>
              )}

              {paymentError && (
                <div className="rounded-sm border border-danger/40 bg-danger-soft/60 p-3.5 flex items-start gap-2.5 text-[12.5px] text-danger">
                  <AlertCircle size={17} className="shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-[13px]">
                      Payment unavailable
                    </div>
                    <div className="mt-0.5 text-danger/90">{paymentError}</div>
                  </div>
                </div>
              )}

              {/* Photo & Premise Visual Verification Card */}
              <div className="rounded-sm border border-line bg-card p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[10px] uppercase tracking-wider text-ink-faint">
                    Verified Sacred Animal & Shelter
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setInspectorCategory("animal")
                      setPhotoInspectorOpen(true)
                    }}
                    className="text-[11.5px] text-saffron font-medium hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <Eye size={12} /> Inspect Gallery
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div
                    onClick={() => {
                      setInspectorCategory("animal")
                      setPhotoInspectorOpen(true)
                    }}
                    className="group relative rounded overflow-hidden aspect-[4/3] bg-paper-deep border border-line cursor-pointer"
                  >
                    <img
                      src={animalPhotos[0]}
                      alt={animal.name}
                      className="w-full h-full object-cover transition duration-300 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent pointer-events-none" />
                    <div className="absolute bottom-1.5 inset-x-2 text-white">
                      <div className="text-[11px] font-medium truncate">
                        🐄 {animal.name}
                      </div>
                      <div className="text-[9.5px] opacity-85 font-mono">
                        {animalPhotos.length} angles
                      </div>
                    </div>
                  </div>

                  <div
                    onClick={() => {
                      setInspectorCategory("shelter")
                      setPhotoInspectorOpen(true)
                    }}
                    className="group relative rounded overflow-hidden aspect-[4/3] bg-paper-deep border border-line cursor-pointer"
                  >
                    <img
                      src={shelterPhotos[0]}
                      alt={gosala.name}
                      className="w-full h-full object-cover transition duration-300 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent pointer-events-none" />
                    <div className="absolute bottom-1.5 inset-x-2 text-white">
                      <div className="text-[11px] font-medium truncate">
                        🏛️ {gosala.name}
                      </div>
                      <div className="text-[9.5px] opacity-85 font-mono">
                        {shelterPhotos.length} facility photos
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-sm border border-line bg-card p-4 space-y-2.5 text-[13px]">
                <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint mb-1">
                  Booking overview
                </div>
                {[
                  [
                    "Service Category",
                    isPairService
                      ? "Gau-Vatsa Jodi Seva (Mother & Calf Pair)"
                      : effectiveAnimalType,
                  ],
                  [
                    "Bovine",
                    `${effectiveAnimalName} (${animal.breed || "Indigenous Gir"})`,
                  ],
                  ["Gosala", gosala.name],
                  ["Date", selectedDateStr],
                  ["Time", `${slot} – ${endTime}`],
                  ["Duration", `${duration} min (${dur.label})`],
                  ["Service address", address],
                ].map(([l, v]) => (
                  <div key={l} className="flex justify-between gap-4">
                    <span className="text-ink-faint shrink-0">{l}</span>
                    <span className="text-ink text-right truncate font-medium">
                      {v}
                    </span>
                  </div>
                ))}
                <div className="flex justify-between items-center text-[12px] pt-1 border-t border-line/60">
                  <span className="text-ink-faint">Pointed GPS Pin</span>
                  <a
                    href={`https://www.google.com/maps/search/?api=1&query=${effectivePointedLat},${effectivePointedLng}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-forest hover:underline font-mono font-semibold inline-flex items-center gap-1"
                  >
                    📍 {effectivePointedLat.toFixed(4)}° N, {effectivePointedLng.toFixed(4)}° E ↗
                  </a>
                </div>
              </div>

              {/* Razorpay Checkout offers UPI, cards, netbanking and wallets itself */}
              <div className="rounded-sm border border-line bg-card p-4">
                <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint mb-3">
                  Payment
                </div>
                <div className="flex items-start gap-3">
                  <div className="h-9 w-9 rounded-md bg-saffron-soft text-saffron-deep grid place-items-center shrink-0">
                    <Lock size={16} />
                  </div>
                  <div className="text-[12.5px] text-ink-soft leading-relaxed">
                    <div className="text-ink font-medium text-[13px]">
                      Secure checkout by Razorpay
                    </div>
                    Pay with UPI (Google Pay, PhonePe, Paytm), cards, NetBanking
                    or wallets. The Razorpay window opens when you tap Pay.
                  </div>
                </div>
              </div>

              <div className="rounded-sm border border-line bg-card p-4">
                <div className="flex items-center justify-between mb-2">
                  <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint">
                    Price breakdown
                  </div>
                  <span className="inline-flex items-center gap-1 text-[10.5px] text-ok bg-ok-soft px-1.5 py-0.5 rounded-xs font-mono font-medium">
                    <ShieldCheck size={11} /> Server-Verified
                  </span>
                </div>
                <div className="space-y-2 text-[13px]">
                  <Line
                    l="Base booking (60 min)"
                    v={backendPricing?.base ?? animal.price}
                  />
                  {quotedPairSurcharge > 0 && (
                    <div className="flex justify-between text-amber-900 font-medium text-[12.5px]">
                      <span>Accompanying Baby Calf Seva (Gau-Vatsa Jodi)</span>
                      <span className="font-mono tabular">
                        +{inr(quotedPairSurcharge)}
                      </span>
                    </div>
                  )}
                  {extraTime > 0 && (
                    <Line
                      l={`Extra time (${duration - 60} min)`}
                      v={extraTime}
                    />
                  )}
                  <Line
                    l={`Transport (${chargeableKm.toFixed(1)} km chargeable)`}
                    v={transport}
                  />
                  {addonTotal - pairSurcharge > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <div className="flex justify-between text-ink-soft text-[12.5px] font-medium">
                        <span>Sacred Offerings & Add-ons</span>
                        <span className="font-mono tabular text-ink font-semibold">
                          +{inr(addonTotal - pairSurcharge)}
                        </span>
                      </div>
                      {selectedAddonItems.length > 0 && (
                        <div className="rounded-lg bg-paper-deep/60 p-2.5 space-y-1.5 border border-line text-[11.5px]">
                          {selectedAddonItems.map((item) => (
                            <div
                              key={item.id}
                              className="flex justify-between items-center text-ink-soft py-0.5"
                            >
                              <div className="flex items-center gap-2 min-w-0 pr-2">
                                <img
                                  src={getOfferingImage(item)}
                                  alt=""
                                  className="w-6 h-6 rounded object-cover border border-line/60 shrink-0 shadow-2xs"
                                  onError={(e) => {
                                    (e.currentTarget as HTMLImageElement).src =
                                      DEFAULT_OFFERING_FALLBACK_IMAGE
                                  }}
                                />
                                <span className="truncate">
                                  {item.name}{" "}
                                  <span className="font-mono text-ink-faint">
                                    ({inr(item.price)} × {item.qty})
                                  </span>
                                </span>
                              </div>
                              <span className="font-mono tabular text-ink font-medium shrink-0">
                                +{inr(item.total)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <Line
                    l={
                      effectiveTaxPct === 0
                        ? "GST / Tax (Section 80G Exempt: 0%)"
                        : `GST / Tax (${effectiveTaxPct}%)`
                    }
                    v={tax}
                  />
                </div>
                <div className="flex justify-between items-center mt-3 pt-3 border-t border-line-strong">
                  <span className="font-serif text-[16px] text-ink">
                    Total payable
                  </span>
                  <span className="font-mono text-[20px] text-ink tabular font-bold">
                    {inr(total)}
                  </span>
                </div>
              </div>

              <div className="flex items-start gap-2 text-[11.5px] text-ink-faint px-1">
                <ShieldCheck size={14} className="text-ok mt-0.5 shrink-0" />
                Payment is verified server-side via webhook. Concurrency-safe
                slot lock ensures no double booking.
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-line bg-card p-4 lg:px-8">
          {step < 5 ? (
            <div className="flex items-center gap-3">
              <div className="min-w-0">
                <div className="font-mono text-[10px] uppercase tracking-wider text-ink-faint">
                  Running total
                </div>
                <div className="font-mono text-[16px] text-ink tabular">
                  {inr(total)}
                </div>
              </div>
              <button
                onClick={() => setStep((s) => s + 1)}
                disabled={!canNext}
                className="ml-auto inline-flex items-center gap-2 bg-saffron text-white rounded-sm px-6 py-3 text-[14px] font-medium hover:bg-saffron-deep disabled:opacity-40 transition-colors shadow-sm"
              >
                Continue <ArrowRight size={16} />
              </button>
            </div>
          ) : (
            <button
              onClick={pay}
              disabled={payingStep !== null || isHoldingSlot || !!holdError}
              className="w-full inline-flex items-center justify-center gap-2 bg-saffron text-white rounded-sm py-3.5 text-[14px] font-medium hover:bg-saffron-deep disabled:opacity-50 disabled:cursor-not-allowed transition-colors shadow-sm"
            >
              {payingStep ? (
                <span className="animate-pulse">{payingStep}</span>
              ) : isHoldingSlot ? (
                <span className="animate-pulse">
                  Securing server slot lock…
                </span>
              ) : holdError ? (
                <span>Slot unavailable · Select new slot</span>
              ) : (
                <>
                  <CreditCard size={16} /> Pay {inr(total)} &amp; Book
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Full-Screen / Modal Photo Inspector Dialog */}
      {photoInspectorOpen && (
        <div className="fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5 animate-in fade-in duration-200">
          <div className="w-full max-w-[520px] max-h-[92vh] bg-card rounded-xl border border-line shadow-2xl flex flex-col overflow-hidden">
            <div className="p-3.5 border-b border-line flex items-center justify-between bg-paper">
              <div className="flex items-center gap-2">
                <Camera size={16} className="text-saffron-deep" />
                <span className="font-serif text-[15px] text-ink font-semibold">
                  Photos & Premises Verification
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPhotoInspectorOpen(false)}
                className="p-1.5 rounded-full text-ink-soft hover:text-ink bg-card border border-line cursor-pointer hover:bg-paper-light transition"
                aria-label="Close photo inspector"
              >
                <X size={15} />
              </button>
            </div>

            <div className="p-3 sm:p-4 overflow-y-auto flex-1">
              <CattleAndShelterGallery
                animal={animal}
                gosalaName={gosala.name}
                initialCategory={inspectorCategory}
              />
            </div>

            <div className="p-3 border-t border-line bg-paper/70 flex items-center justify-between gap-3 text-[12px]">
              <span className="text-ink-faint text-[11px] truncate">
                Inspect sacred cattle and shelter before confirming dakshina
              </span>
              <button
                type="button"
                onClick={() => setPhotoInspectorOpen(false)}
                className="px-3.5 py-1.5 bg-saffron text-white rounded font-medium hover:bg-saffron-deep cursor-pointer shrink-0 transition"
              >
                Back to Booking
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Line({ l, v }: { l: string; v: number }) {
  return (
    <div className="flex justify-between">
      <span className="text-ink-soft">{l}</span>
      <span className="font-mono text-ink tabular">{inr(v)}</span>
    </div>
  )
}
