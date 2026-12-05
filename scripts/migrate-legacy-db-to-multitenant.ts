import dotenv from 'dotenv';
import path from 'path';

if (!process.env.DATABASE_URL) {
  dotenv.config({ path: path.join(process.cwd(), 'backend', '.env') });
  dotenv.config({ path: path.join(process.cwd(), '.env') });
}
dotenv.config();

import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

const LEGACY_COMPANY_NAME = (process.env.LEGACY_COMPANY_NAME || 'Default Company').trim();
const LEGACY_COMPANY_SLUG = (process.env.LEGACY_COMPANY_SLUG || 'default-company').trim().toLowerCase();

const ALL_TENANT_TABLES = [
  'User',
  'Role',
  'configuration',
  'Project',
  'Notification',
  'Reminder',
  'LeaveRequest',
  'CompanyCalendarEvent',
  'ExperienceLetter',
  'Task',
  'Issue',
  'Document',
  'Allocation',
] as const;

const REQUIRED_TENANT_TABLES = [
  'Project',
  'Notification',
  'Reminder',
  'LeaveRequest',
  'CompanyCalendarEvent',
  'ExperienceLetter',
  'Task',
  'Issue',
  'Document',
  'Allocation',
] as const;

async function getAllTableCounts(tx: any): Promise<Record<string, number>> {
  const unionSql = ALL_TENANT_TABLES.map(
    (t) => `SELECT '${t}' AS table_name, COUNT(*)::int AS count FROM "${t}"`
  ).join(' UNION ALL ');
  const rows: Array<{ table_name: string; count: number }> = await tx.$queryRawUnsafe(unionSql);
  const counts: Record<string, number> = {};
  for (const t of ALL_TENANT_TABLES) {
    const found = rows.find((r) => r.table_name === t);
    counts[t] = Number(found?.count ?? 0);
  }
  return counts;
}

async function main() {
  console.log('Starting idempotent zero-data-loss legacy DB -> multi-tenant pre-migration...');
  console.log(`Target Company #1: name="${LEGACY_COMPANY_NAME}", slug="${LEGACY_COMPANY_SLUG}"`);

  await prisma.$transaction(
    async (tx) => {
      // ------------------------------------------------------------------
      // Step A — Snapshot Pre-Migration Counts
      // ------------------------------------------------------------------
      const preCounts = await getAllTableCounts(tx);
      console.log('\n[Step A] Pre-migration row counts:');
      console.table(preCounts);

      // ------------------------------------------------------------------
      // Step B — Expand (Create Company & Add Nullable Columns)
      // ------------------------------------------------------------------
      await tx.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "Company" (
          "id" SERIAL PRIMARY KEY,
          "name" TEXT NOT NULL,
          "slug" TEXT NOT NULL UNIQUE,
          "status" TEXT NOT NULL DEFAULT 'ACTIVE',
          "contactEmail" TEXT,
          "contactPhone" TEXT,
          "address" TEXT,
          "logoUrl" TEXT,
          "maxUsers" INTEGER,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
      `);

      await tx.$executeRawUnsafe(`
        ALTER TABLE "Role"
        ADD COLUMN IF NOT EXISTS "isSuperAdmin" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "isSystemRole" BOOLEAN NOT NULL DEFAULT false;
      `);

      for (const table of ALL_TENANT_TABLES) {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "${table}"
          ADD COLUMN IF NOT EXISTS "companyId" INTEGER;
        `);
      }
      console.log('[Step B] Verified "Company" table and nullable "companyId" columns across all 13 tables.');

      // ------------------------------------------------------------------
      // Step C — Insert Company #1 & Sync Serial Sequence
      // ------------------------------------------------------------------
      const existingCompanies: Array<{ id: number; name: string; slug: string }> =
        await tx.$queryRawUnsafe(
          `SELECT "id", "name", "slug" FROM "Company" WHERE "slug" = $1 ORDER BY "id" ASC LIMIT 1`,
          LEGACY_COMPANY_SLUG
        );

      let companyId: number;
      if (existingCompanies.length > 0) {
        companyId = Number(existingCompanies[0].id);
        console.log(`[Step C] Reusing existing Company #${companyId} (slug="${existingCompanies[0].slug}").`);
      } else {
        const anyExisting: Array<{ id: number; name: string; slug: string }> =
          await tx.$queryRawUnsafe(`SELECT "id", "name", "slug" FROM "Company" ORDER BY "id" ASC LIMIT 1`);

        if (anyExisting.length > 0) {
          companyId = Number(anyExisting[0].id);
          console.log(`[Step C] Reusing existing first Company #${companyId} (slug="${anyExisting[0].slug}").`);
        } else {
          const inserted: Array<{ id: number }> = await tx.$queryRawUnsafe(
            `
              INSERT INTO "Company" ("name", "slug", "status", "createdAt", "updatedAt")
              VALUES ($1, $2, 'ACTIVE', NOW(), NOW())
              ON CONFLICT ("slug") DO NOTHING
              RETURNING "id"
            `,
            LEGACY_COMPANY_NAME,
            LEGACY_COMPANY_SLUG
          );

          if (inserted.length > 0) {
            companyId = Number(inserted[0].id);
          } else {
            const fallback: Array<{ id: number }> = await tx.$queryRawUnsafe(
              `SELECT "id" FROM "Company" WHERE "slug" = $1 LIMIT 1`,
              LEGACY_COMPANY_SLUG
            );
            companyId = Number(fallback[0].id);
          }
          console.log(`[Step C] Created Company #${companyId} ("${LEGACY_COMPANY_NAME}", slug="${LEGACY_COMPANY_SLUG}").`);
        }
      }

      await tx.$executeRawUnsafe(`
        SELECT setval(
          pg_get_serial_sequence('"Company"', 'id'),
          COALESCE((SELECT MAX("id") FROM "Company"), 1),
          true
        );
      `);
      console.log('[Step C] Synchronized "Company" id serial sequence.');

      // ------------------------------------------------------------------
      // Step D — Backfill All Existing Rows to Company #1
      // ------------------------------------------------------------------
      for (const table of ALL_TENANT_TABLES) {
        if (table === 'Role') {
          await tx.$executeRawUnsafe(
            `UPDATE "Role" SET "companyId" = $1 WHERE "companyId" IS NULL AND COALESCE("isSuperAdmin", false) = false;`,
            companyId
          );
        } else if (table === 'User') {
          await tx.$executeRawUnsafe(
            `
              UPDATE "User"
              SET "companyId" = $1
              WHERE "companyId" IS NULL
                AND (
                  "roleId" IS NULL
                  OR "roleId" NOT IN (SELECT "id" FROM "Role" WHERE COALESCE("isSuperAdmin", false) = true)
                );
            `,
            companyId
          );
        } else {
          await tx.$executeRawUnsafe(
            `UPDATE "${table}" SET "companyId" = $1 WHERE "companyId" IS NULL;`,
            companyId
          );
        }
      }

      // Mark highest-privilege company admin role (lowest rank number with canManageUsers = true) as system role
      await tx.$executeRawUnsafe(
        `
          UPDATE "Role"
          SET "isSystemRole" = true
          WHERE "id" = (
            SELECT "id"
            FROM "Role"
            WHERE "companyId" = $1
              AND COALESCE("isSuperAdmin", false) = false
              AND COALESCE("canManageUsers", false) = true
            ORDER BY "rank" ASC, "createdAt" ASC
            LIMIT 1
          )
          AND COALESCE("isSystemRole", false) = false;
        `,
        companyId
      );
      console.log(`[Step D] Backfilled legacy rows to Company #${companyId} and protected primary admin role.`);

      // ------------------------------------------------------------------
      // Step E — Verify Zero NULLs & Matching Row Counts
      // ------------------------------------------------------------------
      const nullCheckSql = REQUIRED_TENANT_TABLES.map(
        (t) => `SELECT '${t}' AS table_name, COUNT(*)::int AS count FROM "${t}" WHERE "companyId" IS NULL`
      ).join(' UNION ALL ');
      const nullResults: Array<{ table_name: string; count: number }> = await tx.$queryRawUnsafe(nullCheckSql);
      for (const row of nullResults) {
        const nullCount = Number(row.count ?? 0);
        if (nullCount > 0) {
          throw new Error(`Verification failed: "${row.table_name}" still has ${nullCount} row(s) with NULL companyId.`);
        }
      }

      const postCounts = await getAllTableCounts(tx);
      for (const table of ALL_TENANT_TABLES) {
        if (postCounts[table] !== preCounts[table]) {
          throw new Error(
            `Row count mismatch on "${table}": pre=${preCounts[table]}, post=${postCounts[table]}. Rolling back.`
          );
        }
      }

      console.log('\n[Step E] Post-backfill row counts (100% matched, 0 NULL companyId on required tables):');
      console.table(postCounts);
    },
    {
      maxWait: 30_000,
      timeout: 180_000,
    }
  );

  console.log('\nPre-migration completed cleanly. Next manual steps:');
  console.log('  1. npx prisma db push');
  console.log('  2. npx prisma db seed');
}

main()
  .catch((err) => {
    console.error('\n[Pre-Migration Failed — Transaction Rolled Back]:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
