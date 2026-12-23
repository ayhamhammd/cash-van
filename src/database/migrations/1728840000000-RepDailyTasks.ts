import { MigrationInterface, QueryRunner } from 'typeorm';

/** Daily tasks the office gives salesmen, who they are for, and who did them. */
export class RepDailyTasks1728840000000 implements MigrationInterface {
  name = 'RepDailyTasks1728840000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "rep_tasks" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        "deleted_at" timestamptz NULL,
        "version" integer NOT NULL DEFAULT 1,
        "title" text NOT NULL,
        "description" text NULL,
        "customer_number" text NULL,
        "schedule" text NOT NULL DEFAULT 'ONCE',
        "start_date" date NOT NULL,
        "end_date" date NULL,
        "weekdays" integer[] NULL,
        "all_reps" boolean NOT NULL DEFAULT false,
        "created_by_user_id" uuid NULL,
        CONSTRAINT "chk_rep_tasks_schedule" CHECK ("schedule" IN ('ONCE','DAILY','WEEKDAYS'))
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_rep_tasks_start" ON "rep_tasks" ("start_date")`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "rep_task_targets" (
        "task_id" uuid NOT NULL REFERENCES "rep_tasks"("id") ON DELETE CASCADE,
        "rep_id" uuid NOT NULL REFERENCES "reps"("id") ON DELETE CASCADE,
        PRIMARY KEY ("task_id", "rep_id")
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_rep_task_targets_rep" ON "rep_task_targets" ("rep_id")`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "rep_task_completions" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "task_id" uuid NOT NULL REFERENCES "rep_tasks"("id") ON DELETE CASCADE,
        "rep_id" uuid NOT NULL REFERENCES "reps"("id") ON DELETE CASCADE,
        "day" date NOT NULL,
        "done_at" timestamptz NOT NULL,
        "latitude" numeric(10,7) NULL,
        "longitude" numeric(10,7) NULL,
        "note" text NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_rep_task_completions" ON "rep_task_completions" ("task_id", "rep_id", "day")`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "idx_rep_task_completions_day" ON "rep_task_completions" ("day")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "rep_task_completions"`);
    await q.query(`DROP TABLE IF EXISTS "rep_task_targets"`);
    await q.query(`DROP TABLE IF EXISTS "rep_tasks"`);
  }
}
