import type { Animal, AnimalType, Prisma } from "@prisma/client"
import { prisma } from "../prisma.ts"
import type { Tx } from "./ledgerService.ts"

const types: Record<AnimalType, string> = {
  COW: "Cow", BULL: "Bull", CALF: "Calf", BUFFALO: "Buffalo", COW_AND_CALF: "Cow & Calf",
}

export function animalType(value: unknown) {
  return (Object.keys(types) as AnimalType[]).find((key) => value === key || value === types[key])
}

export function metadataObject(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {}
}

export function animalMetadata(patch: Record<string, unknown>) {
  const fields = ["tagId", "age", "weight", "height", "category", "assignedHandler", "lactationStatus", "temperament",
    "sacredMarks", "ceremonialPurposes", "diet", "healthNotes", "photo", "photos", "vetInfo", "dietInfo", "customDetails",
    "maxDailyTrips", "maxRadiusKm", "cooldownMinutes"]
  return Object.fromEntries(fields.filter((key) => patch[key] !== undefined).map((key) => [key, patch[key]]))
}

export function serializeAnimal(animal: Animal & { gosala: { name: string } }) {
  const meta = metadataObject(animal.metadata)
  return {
    ...meta,
    id: animal.id,
    name: animal.name,
    type: types[animal.type],
    breed: animal.breed ?? undefined,
    gosala: animal.gosala.name,
    gosalaId: animal.gosalaId,
    age: meta.age ?? (animal.ageYears === null ? "" : `${animal.ageYears} years`),
    ageYears: animal.ageYears ?? undefined,
    price: animal.price,
    status: meta.status ?? (animal.healthStatus === "HEALTHY" ? "Available" : "Resting Buffer"),
    todayBookings: 0,
    maxDailyTrips: meta.maxDailyTrips ?? (animal.type === "CALF" || (animal.ageYears !== null && (animal.ageYears < 3 || animal.ageYears > 10)) ? 1 : 2),
    maxRadiusKm: meta.maxRadiusKm ?? 20,
    cooldownMinutes: meta.cooldownMinutes ?? 90,
    customDetails: meta.customDetails ?? [],
    photos: meta.photos ?? (meta.photo ? [meta.photo] : []),
  }
}

export async function findAnimal(key: string, where: Prisma.AnimalWhereInput = {}, db: Tx = prisma) {
  const byId = await db.animal.findFirst({ where: { ...where, id: key }, include: { gosala: true } })
  if (byId) return { animal: byId, ambiguous: false }
  const results = await db.animal.findMany({
    where: { ...where, name: { equals: key, mode: "insensitive" } },
    include: { gosala: true },
    take: 2,
  })
  return { animal: results.length === 1 ? results[0] : null, ambiguous: results.length > 1 }
}

export function canScheduleAnimal(animal: Pick<Animal, "isActive" | "healthStatus" | "metadata">) {
  return animal.isActive && animal.healthStatus === "HEALTHY" &&
    !["Under Audit", "Vet Care", "Heat Hold", "Recovering", "Resting Buffer"].includes(metadataObject(animal.metadata).status)
}
