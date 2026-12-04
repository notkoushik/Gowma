-- Add the current application and wallet tables to the original PostgreSQL schema.
-- The additive changes also support databases that already received the wallet tables.

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "WalletTransactionType" AS ENUM ('CREDIT', 'DEBIT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "WalletTransactionPurpose" AS ENUM ('TOPUP', 'BOOKING_PAYMENT', 'BOOKING_REFUND', 'GAUSHALA_SETTLEMENT', 'CASHBACK', 'ADJUSTMENT', 'ESCROW_IN', 'ESCROW_OUT', 'TAX_COLLECTED', 'PLATFORM_FEE', 'SETTLEMENT_RELEASE', 'WITHDRAWAL_HOLD', 'WITHDRAWAL_PAID', 'WITHDRAWAL_REVERSAL');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "WalletKind" AS ENUM ('USER', 'ESCROW', 'PLATFORM', 'TAX', 'WITHDRAWAL_HOLD');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "BookingSettlementStatus" AS ENUM ('HELD', 'READY_FOR_APPROVAL', 'RELEASED', 'REJECTED', 'REFUNDED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "SplitRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "PayoutAccountType" AS ENUM ('BANK', 'UPI');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "WithdrawalStatus" AS ENUM ('PROCESSING', 'PAID', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "WalletTransactionStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED', 'REVERSED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AlterTable
ALTER TABLE "animals" ADD COLUMN IF NOT EXISTS "metadata" JSONB;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "walletTxId" TEXT;

-- AlterTable
ALTER TABLE "gosalas" ADD COLUMN IF NOT EXISTS "adminEmail" TEXT,
ADD COLUMN IF NOT EXISTS "adminId" TEXT,
ADD COLUMN IF NOT EXISTS "adminName" TEXT,
ADD COLUMN IF NOT EXISTS "metadata" JSONB;

-- AlterTable
ALTER TABLE "master_pricing_config" ALTER COLUMN "rounding" SET DEFAULT 'Nearest ₹10';

-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "metadata" JSONB,
ADD COLUMN IF NOT EXISTS "uniqueId" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "empanelled_vets" (
    "id" TEXT NOT NULL,
    "gosalaId" TEXT,
    "name" TEXT NOT NULL,
    "qualification" TEXT NOT NULL,
    "regNo" TEXT NOT NULL,
    "clinic" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "specialization" TEXT NOT NULL,
    "emergency24x7" BOOLEAN NOT NULL DEFAULT true,
    "assignedGosalas" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "empanelled_vets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "wallets" (
    "id" TEXT NOT NULL,
    "kind" "WalletKind" NOT NULL DEFAULT 'USER',
    "systemKey" TEXT,
    "userId" TEXT,
    "balancePaise" BIGINT NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "wallet_transactions" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "type" "WalletTransactionType" NOT NULL,
    "purpose" "WalletTransactionPurpose" NOT NULL,
    "status" "WalletTransactionStatus" NOT NULL DEFAULT 'PENDING',
    "balanceBefore" BIGINT NOT NULL,
    "balanceAfter" BIGINT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "referenceId" TEXT,
    "groupId" TEXT,
    "bookingId" TEXT,
    "description" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallet_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "wallet_config" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "platformBp" INTEGER NOT NULL DEFAULT 1000,
    "settlementDelayDays" INTEGER NOT NULL DEFAULT 2,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallet_config_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "split_policies" (
    "id" TEXT NOT NULL,
    "policyKey" TEXT NOT NULL,
    "gosalaId" TEXT,
    "managerBp" INTEGER NOT NULL,
    "approvedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "split_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "split_policy_requests" (
    "id" TEXT NOT NULL,
    "policyKey" TEXT NOT NULL,
    "gosalaId" TEXT,
    "gosalaName" TEXT,
    "currentManagerBp" INTEGER,
    "proposedManagerBp" INTEGER NOT NULL,
    "status" "SplitRequestStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "requestedByName" TEXT NOT NULL,
    "reason" TEXT,
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decisionNote" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "split_policy_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "booking_settlements" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "gosalaId" TEXT NOT NULL,
    "gosalaName" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "grossPaise" BIGINT NOT NULL,
    "taxPaise" BIGINT NOT NULL,
    "platformPaise" BIGINT NOT NULL,
    "adminPaise" BIGINT NOT NULL,
    "managerPaise" BIGINT NOT NULL,
    "platformBp" INTEGER NOT NULL,
    "managerBp" INTEGER NOT NULL,
    "adminBp" INTEGER NOT NULL,
    "paymentSource" TEXT NOT NULL,
    "status" "BookingSettlementStatus" NOT NULL DEFAULT 'HELD',
    "paidAt" TIMESTAMP(3) NOT NULL,
    "eligibleAt" TIMESTAMP(3) NOT NULL,
    "readyAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "decidedByName" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "releaseGroupId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "booking_settlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "payout_accounts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "PayoutAccountType" NOT NULL,
    "holderName" TEXT NOT NULL,
    "accountLast4" TEXT,
    "ifsc" TEXT,
    "vpa" TEXT,
    "accountNumberEnc" TEXT,
    "providerContactId" TEXT,
    "providerFundAccountId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "usableFrom" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "withdrawal_requests" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "payoutAccountId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'PROCESSING',
    "mode" TEXT NOT NULL DEFAULT 'SANDBOX',
    "providerPayoutId" TEXT,
    "utr" TEXT,
    "failureReason" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "withdrawal_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "withdrawal_otps" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "otpHash" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "payoutAccountId" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "used" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "withdrawal_otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "provider_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "wallet_audit_logs" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "empanelled_vets_regNo_key" ON "empanelled_vets"("regNo");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "empanelled_vets_gosalaId_idx" ON "empanelled_vets"("gosalaId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "wallets_systemKey_key" ON "wallets"("systemKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "wallets_userId_key" ON "wallets"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallets_userId_idx" ON "wallets"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "wallet_transactions_idempotencyKey_key" ON "wallet_transactions"("idempotencyKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_transactions_walletId_createdAt_idx" ON "wallet_transactions"("walletId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_transactions_referenceId_idx" ON "wallet_transactions"("referenceId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_transactions_groupId_idx" ON "wallet_transactions"("groupId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_transactions_bookingId_idx" ON "wallet_transactions"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_transactions_purpose_status_idx" ON "wallet_transactions"("purpose", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "split_policies_policyKey_key" ON "split_policies"("policyKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "split_policy_requests_status_idx" ON "split_policy_requests"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "split_policy_requests_policyKey_idx" ON "split_policy_requests"("policyKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "booking_settlements_bookingId_key" ON "booking_settlements"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_settlements_status_eligibleAt_idx" ON "booking_settlements"("status", "eligibleAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_settlements_gosalaId_idx" ON "booking_settlements"("gosalaId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "payout_accounts_userId_idx" ON "payout_accounts"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "withdrawal_requests_idempotencyKey_key" ON "withdrawal_requests"("idempotencyKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "withdrawal_requests_userId_requestedAt_idx" ON "withdrawal_requests"("userId", "requestedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "withdrawal_requests_status_idx" ON "withdrawal_requests"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "withdrawal_otps_userId_used_idx" ON "withdrawal_otps"("userId", "used");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "provider_events_eventId_key" ON "provider_events"("eventId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_audit_logs_createdAt_idx" ON "wallet_audit_logs"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_audit_logs_actorId_idx" ON "wallet_audit_logs"("actorId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "wallet_audit_logs_targetType_targetId_idx" ON "wallet_audit_logs"("targetType", "targetId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "bookings_paymentId_key" ON "bookings"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "users_uniqueId_key" ON "users"("uniqueId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "users_uniqueId_idx" ON "users"("uniqueId");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "empanelled_vets" ADD CONSTRAINT "empanelled_vets_gosalaId_fkey" FOREIGN KEY ("gosalaId") REFERENCES "gosalas"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "wallets" ADD CONSTRAINT "wallets_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "wallets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A wallet can never go below zero
DO $$ BEGIN
  ALTER TABLE "wallets" ADD CONSTRAINT "wallets_balance_not_negative" CHECK ("balancePaise" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Every ledger entry and withdrawal is for a positive amount
DO $$ BEGIN
  ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_amount_positive" CHECK ("amountPaise" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "withdrawal_requests" ADD CONSTRAINT "withdrawal_requests_amount_positive" CHECK ("amountPaise" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- A settlement's four parts always add up to what the customer paid
DO $$ BEGIN
  ALTER TABLE "booking_settlements" ADD CONSTRAINT "booking_settlements_parts_add_up"
    CHECK ("taxPaise" + "platformPaise" + "adminPaise" + "managerPaise" = "grossPaise"
           AND "taxPaise" >= 0 AND "platformPaise" >= 0 AND "adminPaise" >= 0 AND "managerPaise" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Percentages stay between 0% and 100%
DO $$ BEGIN
  ALTER TABLE "split_policies" ADD CONSTRAINT "split_policies_bp_range" CHECK ("managerBp" >= 0 AND "managerBp" <= 10000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "wallet_config" ADD CONSTRAINT "wallet_config_bp_range" CHECK ("platformBp" >= 0 AND "platformBp" <= 10000 AND "settlementDelayDays" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
