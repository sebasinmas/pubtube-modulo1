import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  pgEnum,
  bigint,
  integer,
  text,
  unique,
  check,
  uniqueIndex,
  index,
  jsonb,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const videoStatusEnum = pgEnum('video_status', [
  'borrador',
  'listo',
  'programado',
  'publicado',
]);

export type VideoStatusValue = (typeof videoStatusEnum.enumValues)[number];

export const videos = pgTable(
  'videos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    status: videoStatusEnum('status').default('borrador').notNull(),
    scheduled_at: timestamp('scheduled_at', { mode: 'date' }),
    youtube_url: varchar('youtube_url', { length: 255 }),
    thumbnail_url: varchar('thumbnail_url', { length: 512 }),
    filename: varchar('filename', { length: 255 }).notNull(),
    object_key: varchar('object_key', { length: 512 }).notNull(),
    minio_upload_id: varchar('minio_upload_id', { length: 255 }).notNull(),
    size_bytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    checksum_sha256: varchar('checksum_sha256', { length: 64 }),
    checksum_declarado: varchar('checksum_declarado', { length: 64 }),
    // NULL conserva el estado de contenidos previos sin propietario verificable.
    owner_id: text('owner_id'),
    created_at: timestamp('created_at', { mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('videos_checksum_sha256_unique').on(t.checksum_sha256),
    index('videos_status_idx').on(t.status),
  ],
);

export type VideoRow = typeof videos.$inferSelect;

export const visibilityEnum = pgEnum('video_visibility', [
  'public',
  'private',
  'unlisted',
]);

export const metadataVersions = pgTable(
  'metadata_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    videoId: uuid('video_id')
      .notNull()
      .references(() => videos.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    title: varchar('title', { length: 100 }).notNull(),
    description: text('description'),
    tags: text('tags').array(),
    visibility: visibilityEnum('visibility').notNull().default('private'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('metadata_versions_video_id_version_unique').on(
      t.videoId,
      t.version,
    ),
    check('metadata_versions_version_positive', sql`${t.version} >= 1`),
    check(
      'metadata_versions_title_not_blank',
      sql`char_length(btrim(${t.title})) > 0`,
    ),
  ],
);

/*
  Outbox transaccional: cada evento se escribe junto al cambio que lo origina y
  el relay lo envía a RabbitMQ. `id` coincide con EventEnvelope.id.
*/
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(),
    routing_key: varchar('routing_key', { length: 255 }).notNull(),
    envelope: jsonb('envelope').$type<Record<string, unknown>>().notNull(),
    attempts: integer('attempts').notNull().default(0),
    next_attempt_at: timestamp('next_attempt_at', {
      mode: 'date',
      withTimezone: true,
    })
      .defaultNow()
      .notNull(),
    published_at: timestamp('published_at', {
      mode: 'date',
      withTimezone: true,
    }),
    last_error: text('last_error'),
    created_at: timestamp('created_at', { mode: 'date', withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('outbox_events_pendientes_idx')
      .on(t.next_attempt_at)
      .where(sql`${t.published_at} IS NULL`),
  ],
);

export type OutboxRow = typeof outboxEvents.$inferSelect;
