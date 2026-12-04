-- CreateEnum
CREATE TYPE "UserRole" AS ENUM ('SUPER_ADMIN', 'OPERATIONS_ADMIN', 'GOSALA_MANAGER', 'DRIVER', 'CUSTOMER');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('PAYMENT_VERIFIED', 'MANAGER_REVIEW', 'MANAGER_CONFIRMED', 'ADMIN_REVIEW', 'CONFIRMED', 'IN_SERVICE', 'COMPLETED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AnimalType" AS ENUM ('COW', 'CALF', 'BULL', 'BUFFALO', 'COW_AND_CALF');

-- CreateEnum
CREATE TYPE "HealthStatus" AS ENUM ('HEALTHY', 'RESTING', 'MEDICAL_ATTENTION', 'INACTIVE');

-- CreateEnum
CREATE TYPE "SettlementStatus" AS ENUM ('PENDING', 'APPROVED', 'PROCESSING', 'PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATED', 'MANAGER_CONFIRMED', 'MANAGER_REJECTED', 'ADMIN_CONFIRMED', 'ADMIN_REJECTED', 'DRIVER_ASSIGNED', 'STAGE_ADVANCED', 'SLOT_BLOCKED', 'SLOT_UNBLOCKED', 'HANDOVER_VERIFIED');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "role" "UserRole" NOT NULL,
    "password" TEXT,
    "avatar" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gosalas" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "contactPhone" TEXT NOT NULL,
    "contactEmail" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "baseCowPrice" INTEGER DEFAULT 3500,
    "baseBullPrice" INTEGER DEFAULT 4000,
    "baseCalfPrice" INTEGER DEFAULT 2500,
    "baseBuffaloPrice" INTEGER DEFAULT 3800,
    "basePairPrice" INTEGER DEFAULT 4800,
    "partnershipTier" TEXT DEFAULT 'STANDARD',
    "commissionType" TEXT DEFAULT 'PERCENTAGE',
    "commissionValue" DOUBLE PRECISION,
    "taxTreatment" TEXT DEFAULT 'STANDARD_GST',
    "customTaxPct" DOUBLE PRECISION,
    "bufferMinutes" INTEGER DEFAULT 30,
    "partnershipNotes" TEXT,
    CONSTRAINT "gosalas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gosala_manager_assignments" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Active',
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "gosala_manager_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "animals" (
    "id" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "AnimalType" NOT NULL,
    "breed" TEXT,
    "ageYears" INTEGER,
    "healthStatus" "HealthStatus" NOT NULL DEFAULT 'HEALTHY',
    "price" INTEGER NOT NULL DEFAULT 3500,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "animals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bookings" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "animalId" TEXT NOT NULL,
    "driverId" TEXT,
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT NOT NULL,
    "animalName" TEXT NOT NULL,
    "animalType" "AnimalType" NOT NULL,
    "gosalaName" TEXT NOT NULL,
    "bookingDate" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "distanceKm" DOUBLE PRECISION NOT NULL,
    "baseRate" INTEGER NOT NULL,
    "extraTimeFee" INTEGER NOT NULL,
    "transportFee" INTEGER NOT NULL,
    "addonsFee" INTEGER NOT NULL,
    "taxFee" INTEGER NOT NULL,
    "discountFee" INTEGER NOT NULL,
    "totalAmount" INTEGER NOT NULL,
    "commissionPct" DOUBLE PRECISION NOT NULL,
    "commissionAmount" INTEGER NOT NULL,
    "gosalaPayable" INTEGER NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'PAYMENT_VERIFIED',
    "driverStage" INTEGER NOT NULL DEFAULT 0,
    "isPaid" BOOLEAN NOT NULL DEFAULT true,
    "paymentProvider" TEXT DEFAULT 'RAZORPAY',
    "paymentOrderId" TEXT,
    "paymentId" TEXT,
    "paymentStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "paymentCapturedAt" TIMESTAMP(3),
    "freeKmSnapshot" DOUBLE PRECISION NOT NULL DEFAULT 5.0,
    "perKmSnapshot" DOUBLE PRECISION NOT NULL DEFAULT 50.0,
    "extraUnitRateSnapshot" INTEGER NOT NULL DEFAULT 500,
    "commissionSnapshot" INTEGER NOT NULL DEFAULT 0,
    "managerRemark" TEXT,
    "adminRemark" TEXT,
    "handoverOtp" TEXT DEFAULT '4819',
    "handoverOtpVerified" BOOLEAN NOT NULL DEFAULT false,
    "handoverOtpVerifiedAt" TIMESTAMP(3),
    "driverPhone" TEXT,
    "driverVehiclePlate" TEXT,
    "driverVehicleModel" TEXT,
    "driverRating" DOUBLE PRECISION,
    "driverTotalTrips" INTEGER,
    "driverAvatar" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "pricingConfigId" INTEGER DEFAULT 1,
    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_audit_trails" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorRole" "UserRole" NOT NULL,
    "actorName" TEXT NOT NULL,
    "action" "AuditAction" NOT NULL,
    "remark" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "approval_audit_trails_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "temporary_slot_holds" (
    "id" TEXT NOT NULL,
    "animalId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "consumedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "temporary_slot_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "animal_schedule_blocks" (
    "id" TEXT NOT NULL,
    "animalId" TEXT NOT NULL,
    "animalName" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "timeSlot" TEXT NOT NULL,
    "reason" TEXT,
    "blockedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "animal_schedule_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "master_pricing_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "standardMin" INTEGER NOT NULL DEFAULT 60,
    "extraUnitMin" INTEGER NOT NULL DEFAULT 30,
    "extraUnitRate" INTEGER NOT NULL DEFAULT 500,
    "freeKm" DOUBLE PRECISION NOT NULL DEFAULT 5.0,
    "perKm" DOUBLE PRECISION NOT NULL DEFAULT 50.0,
    "taxPct" DOUBLE PRECISION NOT NULL DEFAULT 12.0,
    "commissionPct" DOUBLE PRECISION NOT NULL DEFAULT 20.0,
    "maxDurationMin" INTEGER NOT NULL DEFAULT 240,
    "bufferMin" INTEGER NOT NULL DEFAULT 30,
    "rounding" TEXT NOT NULL DEFAULT 'Nearest Γé╣10',
    "samagriGaushalaCutPct" DOUBLE PRECISION DEFAULT 90.0,
    "transportPassThroughPct" DOUBLE PRECISION DEFAULT 100.0,
    "autoSweepEnabled" BOOLEAN DEFAULT true,
    "disbursementCycle" TEXT DEFAULT 'CONTINUOUS_T_PLUS_ONE',
    "autoSweepHour" INTEGER DEFAULT 23,
    "autoSweepMinute" INTEGER DEFAULT 59,
    "updatedByRole" TEXT NOT NULL DEFAULT 'SUPER_ADMIN',
    "updatedByName" TEXT NOT NULL DEFAULT 'Vikramaditya Hegde',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "master_pricing_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gosala_offerings" (
    "id" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "desc" TEXT,
    "price" INTEGER NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'puja',
    "inStock" BOOLEAN NOT NULL DEFAULT true,
    "maxQty" INTEGER NOT NULL DEFAULT 5,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "gosala_offerings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_batches" (
    "id" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "gosalaName" TEXT NOT NULL,
    "batch" TEXT NOT NULL,
    "bookingsCount" INTEGER NOT NULL,
    "grossAmount" INTEGER NOT NULL,
    "commissionPct" DOUBLE PRECISION NOT NULL,
    "commissionAmount" INTEGER NOT NULL,
    "payableAmount" INTEGER NOT NULL,
    "status" "SettlementStatus" NOT NULL DEFAULT 'PENDING',
    "utrNumber" TEXT,
    "bankBeneficiary" TEXT,
    "bankName" TEXT,
    "accountMasked" TEXT,
    "ifscCode" TEXT,
    "payoutMode" TEXT DEFAULT 'RBI_RTGS',
    "disbursedAt" TIMESTAMP(3),
    "disbursementCycle" TEXT DEFAULT 'CONTINUOUS_T_PLUS_ONE',
    "idempotencyKey" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "settlement_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification_otps" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'EMAIL',
    "purpose" TEXT NOT NULL DEFAULT 'PASSWORD_RESET',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "used" BOOLEAN NOT NULL DEFAULT false,
    "usedAt" TIMESTAMP(3),
    "ipAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "verification_otps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_email_idx" ON "users"("email");

-- CreateIndex
CREATE INDEX "users_role_idx" ON "users"("role");

-- CreateIndex
CREATE UNIQUE INDEX "gosalas_name_key" ON "gosalas"("name");

-- CreateIndex
CREATE INDEX "gosalas_region_idx" ON "gosalas"("region");

-- CreateIndex
CREATE INDEX "gosala_manager_assignments_gosalaId_idx" ON "gosala_manager_assignments"("gosalaId");

-- CreateIndex
CREATE UNIQUE INDEX "gosala_manager_assignments_userId_gosalaId_key" ON "gosala_manager_assignments"("userId", "gosalaId");

-- CreateIndex
CREATE INDEX "animals_gosalaId_idx" ON "animals"("gosalaId");

-- CreateIndex
CREATE INDEX "animals_type_idx" ON "animals"("type");

-- CreateIndex
CREATE UNIQUE INDEX "animals_gosalaId_name_key" ON "animals"("gosalaId", "name");

-- CreateIndex
CREATE INDEX "bookings_animalId_bookingDate_status_idx" ON "bookings"("animalId", "bookingDate", "status");

-- CreateIndex
CREATE INDEX "bookings_gosalaId_bookingDate_idx" ON "bookings"("gosalaId", "bookingDate");

-- CreateIndex
CREATE INDEX "bookings_customerId_idx" ON "bookings"("customerId");

-- CreateIndex
CREATE INDEX "bookings_driverId_idx" ON "bookings"("driverId");

-- CreateIndex
CREATE INDEX "bookings_pricingConfigId_idx" ON "bookings"("pricingConfigId");

-- CreateIndex
CREATE INDEX "bookings_status_idx" ON "bookings"("status");

-- CreateIndex
CREATE INDEX "approval_audit_trails_bookingId_idx" ON "approval_audit_trails"("bookingId");

-- CreateIndex
CREATE INDEX "approval_audit_trails_actorId_idx" ON "approval_audit_trails"("actorId");

-- CreateIndex
CREATE INDEX "temporary_slot_holds_animalId_date_expiresAt_idx" ON "temporary_slot_holds"("animalId", "date", "expiresAt");

-- CreateIndex
CREATE INDEX "temporary_slot_holds_customerId_status_expiresAt_idx" ON "temporary_slot_holds"("customerId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "animal_schedule_blocks_animalId_date_idx" ON "animal_schedule_blocks"("animalId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "animal_schedule_blocks_animalId_date_timeSlot_key" ON "animal_schedule_blocks"("animalId", "date", "timeSlot");

-- CreateIndex
CREATE INDEX "gosala_offerings_gosalaId_idx" ON "gosala_offerings"("gosalaId");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_batches_utrNumber_key" ON "settlement_batches"("utrNumber");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_batches_idempotencyKey_key" ON "settlement_batches"("idempotencyKey");

-- CreateIndex
CREATE INDEX "settlement_batches_gosalaId_batch_idx" ON "settlement_batches"("gosalaId", "batch");

-- CreateIndex
CREATE INDEX "settlement_batches_status_idx" ON "settlement_batches"("status");

-- CreateIndex
CREATE INDEX "verification_otps_identifier_purpose_used_idx" ON "verification_otps"("identifier", "purpose", "used");

-- AddForeignKey
ALTER TABLE "gosala_manager_assignments" ADD CONSTRAINT "gosala_manager_assignments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gosala_manager_assignments" ADD CONSTRAINT "gosala_manager_assignments_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "animals" ADD CONSTRAINT "animals_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_animalId_fkey" FOREIGN KEY ("animalId") REFERENCES "animals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_pricingConfigId_fkey" FOREIGN KEY ("pricingConfigId") REFERENCES "master_pricing_config"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_audit_trails" ADD CONSTRAINT "approval_audit_trails_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_audit_trails" ADD CONSTRAINT "approval_audit_trails_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_slot_holds" ADD CONSTRAINT "temporary_slot_holds_animalId_fkey" FOREIGN KEY ("animalId") REFERENCES "animals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "temporary_slot_holds" ADD CONSTRAINT "temporary_slot_holds_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "animal_schedule_blocks" ADD CONSTRAINT "animal_schedule_blocks_animalId_fkey" FOREIGN KEY ("animalId") REFERENCES "animals"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "animal_schedule_blocks" ADD CONSTRAINT "animal_schedule_blocks_blockedById_fkey" FOREIGN KEY ("blockedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gosala_offerings" ADD CONSTRAINT "gosala_offerings_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_batches" ADD CONSTRAINT "settlement_batches_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
