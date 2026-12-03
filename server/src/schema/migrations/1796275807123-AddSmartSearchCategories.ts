import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "smart_search" ADD "categories" character varying[];`.execute(db);
  await sql`ALTER TABLE "smart_search" ADD "sureCategories" character varying[];`.execute(db);
  await sql`CREATE INDEX "smart_search_categories_idx" ON "smart_search" USING gin ("categories");`.execute(db);
  await sql`INSERT INTO "migration_overrides" ("name", "value") VALUES ('index_smart_search_categories_idx', '{"type":"index","name":"smart_search_categories_idx","sql":"CREATE INDEX \\"smart_search_categories_idx\\" ON \\"smart_search\\" USING gin (\\"categories\\");"}'::jsonb);`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "smart_search" DROP COLUMN "categories";`.execute(db);
  await sql`ALTER TABLE "smart_search" DROP COLUMN "sureCategories";`.execute(db);
  await sql`DROP INDEX "smart_search_categories_idx";`.execute(db);
  await sql`DELETE FROM "migration_overrides" WHERE "name" = 'index_smart_search_categories_idx';`.execute(db);
}
