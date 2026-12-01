import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "smart_search" ADD "bias" real;`.execute(db);
  await sql`CREATE TABLE "smart_search_bank" (
  "model" character varying NOT NULL,
  "word" character varying NOT NULL,
  "embedding" vector NOT NULL,
  CONSTRAINT "smart_search_bank_pkey" PRIMARY KEY ("model", "word")
);`.execute(db);
  await sql`ALTER TABLE "smart_search_bank" ALTER COLUMN "embedding" SET STORAGE EXTERNAL;`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE "smart_search" DROP COLUMN "bias";`.execute(db);
  await sql`DROP TABLE "smart_search_bank";`.execute(db);
}
