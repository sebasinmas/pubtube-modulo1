CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"routing_key" varchar(255) NOT NULL,
	"envelope" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_events_pendientes_idx" ON "outbox_events" USING btree ("next_attempt_at") WHERE "outbox_events"."published_at" IS NULL;