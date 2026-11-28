import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "app_log" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  "userId" uuid NOT NULL,
  "reason" character varying NOT NULL,
  "device" character varying,
  "appVersion" character varying,
  "size" bigint NOT NULL,
  "path" text NOT NULL,
  CONSTRAINT "app_log_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "app_log_pkey" PRIMARY KEY ("id")
);`.execute(db);
  await sql`CREATE INDEX "app_log_createdAt_idx" ON "app_log" ("createdAt");`.execute(db);
  await sql`CREATE INDEX "app_log_userId_idx" ON "app_log" ("userId");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "app_log";`.execute(db);
}
