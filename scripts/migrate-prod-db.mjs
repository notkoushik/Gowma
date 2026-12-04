import { existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { loadEnvFile } from "node:process"
import { fileURLToPath } from "node:url"
import { Prisma, PrismaClient } from "@prisma/client"

// This command audits the database. Use tracked Prisma migrations for schema changes.
const envFile = fileURLToPath(new URL("../.env", import.meta.url))
if (!process.env.ANALYSIS_DATABASE_URL && existsSync(envFile)) {
  loadEnvFile(envFile)
}

const analysisUrl = process.env.ANALYSIS_DATABASE_URL
if (!analysisUrl) {
  console.error(
    "Set ANALYSIS_DATABASE_URL in the environment or the ignored .env file.",
  )
  process.exit(2)
}

const prisma = new PrismaClient({ datasourceUrl: analysisUrl })

try {
  const migrations = await readdir(
    new URL("../prisma/migrations/", import.meta.url),
    {
      withFileTypes: true,
    },
  )
  const { tables, history, integrity } = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`
      const columns = await tx.$queryRaw`
        SELECT table_name AS "table", column_name AS "column"
        FROM information_schema.columns
        WHERE table_schema = current_schema()
      `
      const tables = new Map()
      for (const { table, column } of columns) {
        if (!tables.has(table)) tables.set(table, new Set())
        tables.get(table).add(column)
      }

      const history = tables.has("_prisma_migrations")
        ? await tx.$queryRaw`
            SELECT migration_name AS "name", finished_at IS NOT NULL AS "applied"
            FROM "_prisma_migrations"
            WHERE rolled_back_at IS NULL
          `
        : null

      const dataCheckColumns = [
        ["users", "metadata"],
        ["gosalas", "metadata"],
        ["wallets", "balancePaise"],
        ["bookings", "walletTxId"],
        ["wallet_transactions", "id"],
      ]
      const canCheckData = dataCheckColumns.every(([table, column]) =>
        tables.get(table)?.has(column),
      )
      const [integrity] = canCheckData
        ? await tx.$queryRaw`
            SELECT
              (SELECT count(*) FROM "users"
               WHERE jsonb_typeof("metadata") = 'object' AND "metadata" ? 'password')
                AS "Users with a password field in metadata",
              (SELECT count(*) FROM "gosalas"
               WHERE jsonb_typeof("metadata") = 'object'
                 AND "metadata" ?| ARRAY['newManager', 'password', 'metadata'])
                AS "Gaushalas with legacy manager provisioning metadata",
              (SELECT count(*) FROM "wallets" WHERE "balancePaise" < 0)
                AS "Wallets with a negative balance",
              (SELECT count(*) FROM "bookings" AS b
               WHERE b."walletTxId" IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM "wallet_transactions" AS t WHERE t."id" = b."walletTxId"
               )) AS "Bookings with a missing wallet transaction"
          `
        : []
      return { tables, history, integrity }
    },
    { timeout: 30_000 },
  )

  console.log("Connected to PostgreSQL in a read-only transaction.")
  const issues = []
  for (const model of Prisma.dmmf.datamodel.models) {
    const table = model.dbName ?? model.name
    const columns = tables.get(table)
    if (!columns) {
      issues.push(`Missing table: ${table}`)
      continue
    }
    const missing = model.fields
      .filter((field) => field.kind === "scalar" || field.kind === "enum")
      .map((field) => field.dbName ?? field.name)
      .filter((column) => !columns.has(column))
    if (missing.length)
      issues.push(`Missing columns on ${table}: ${missing.join(", ")}`)
  }

  if (!history) {
    issues.push(
      "Prisma migration history is missing. Baseline the existing schema before deploying.",
    )
  } else {
    const applied = new Set(
      history.filter((migration) => migration.applied).map(({ name }) => name),
    )
    const pending = migrations
      .filter((entry) => entry.isDirectory() && !applied.has(entry.name))
      .map((entry) => entry.name)
    const unfinished = history.filter((migration) => !migration.applied).length
    if (pending.length)
      issues.push(`Unapplied migrations: ${pending.join(", ")}`)
    if (unfinished) issues.push(`Unfinished migration records: ${unfinished}`)
  }

  if (!integrity)
    issues.push(
      "Data checks require the missing application tables and columns.",
    )
  let hasDataIssues = false
  for (const [check, count] of Object.entries(integrity ?? {})) {
    console.log(`${check}: ${count}`)
    if (count > 0n) hasDataIssues = true
  }

  if (issues.length) {
    console.error("Schema and migration issues:")
    for (const issue of issues) console.error(`- ${issue}`)
  }
  if (hasDataIssues)
    console.error("One or more data checks found affected records.")
  if (issues.length || hasDataIssues) process.exitCode = 1
  else console.log("All database checks passed.")
} catch (error) {
  const code = error.code ?? error.errorCode
  console.error(
    `Database checks could not finish${
      /^P\d{4}$/.test(code) ? ` (${code})` : ""
    }.`,
  )
  process.exitCode = 2
} finally {
  await prisma.$disconnect()
}
