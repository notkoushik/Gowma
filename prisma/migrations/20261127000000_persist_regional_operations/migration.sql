CREATE TABLE "operational_region_records" (
    "id" TEXT NOT NULL,
    "districtKey" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "operational_region_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "operational_region_records_districtKey_key" ON "operational_region_records"("districtKey");

CREATE TABLE "operational_migration_records" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "operational_migration_records_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "operational_migration_records_createdAt_idx" ON "operational_migration_records"("createdAt");
