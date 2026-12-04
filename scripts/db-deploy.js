import { execSync } from "child_process"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

console.log("[Build] Running prisma generate...")
try {
  execSync("npx prisma generate", { stdio: ["ignore", "inherit", "pipe"] })
} catch (err) {
  const details = err.stderr?.toString() || err.message
  const require = createRequire(import.meta.url)
  const clientSchema = "node_modules/.prisma/client/schema.prisma"
  const schemaText = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n")
  const lockedEngine = process.platform === "win32" && /EPERM:.*rename.*query_engine-windows\.dll\.node/i.test(details)
  if (!lockedEngine || !existsSync(clientSchema) || schemaText(clientSchema) !== schemaText("prisma/schema.prisma") ||
      require("@prisma/client").Prisma.prismaVersion.client !== require("prisma/package.json").version) {
    console.error("[Build] prisma generate failed:", details)
    process.exit(1)
  }
  console.warn("[Build] Windows engine is in use. Verified the existing client schema and version.")
}

const dbUrl =
  process.env.DATABASE_URL ||
  process.env.DATABASE_PRISMA_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.POSTGRES_URL ||
  process.env.STORAGE_POSTGRES_PRISMA_URL ||
  process.env.DATABASE_PRISMA_DATABASE_URL ||
  process.env.DATABASE_POSTGRES_URL ||
  ""
if (dbUrl) {
  process.env.DATABASE_URL = dbUrl
}

if (process.env.VERCEL && !dbUrl) {
  console.error("[Build] No PostgreSQL connection is configured for this Vercel environment.")
  process.exit(1)
}

const dbHost = dbUrl ? new URL(dbUrl).hostname : ""
if (dbHost && !["localhost", "127.0.0.1", "[::1]"].includes(dbHost)) {
  console.log("[Build] Applying tracked PostgreSQL migrations...")
  try {
    execSync("npx prisma migrate deploy", { stdio: "inherit" })
  } catch {
    console.error("[Build] PostgreSQL migrations failed.")
    process.exit(1)
  }
} else {
  console.log("[Build] No cloud database migration required for this build.")
}
