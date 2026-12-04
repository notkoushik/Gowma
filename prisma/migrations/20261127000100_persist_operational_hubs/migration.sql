CREATE TABLE "operational_hub_records" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "operational_hub_records_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "operational_hub_records_key_key" ON "operational_hub_records"("key");
