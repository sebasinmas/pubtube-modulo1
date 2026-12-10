import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { outboxEvents, type OutboxRow } from '../../db/schema.js';
import type { DrizzleDb, DrizzleTx } from '../../db/types.js';
import type { EventEnvelope } from './event-envelope.js';

const dentroDe = (ms: number) =>
  sql`now() + make_interval(secs => ${ms / 1000})`;

@Injectable()
export class OutboxRepository {
  constructor(@Inject('DATABASE_CONNECTION') private readonly db: DrizzleDb) {}

  /** Con `tx`, el evento se confirma (o se revierte) junto al cambio. */
  async insertar(envelope: EventEnvelope, tx?: DrizzleTx): Promise<void> {
    await (tx ?? this.db).insert(outboxEvents).values({
      id: envelope.id,
      routing_key: envelope.type,
      envelope: { ...envelope },
    });
  }

  /*
    Reserva un lote de pendientes en un único UPDATE autocommit: SKIP LOCKED
    evita que dos instancias tomen la misma fila y, si el proceso muere, la
    fila vuelve a estar disponible al vencer la reserva.
  */
  async reclamar(limite: number, reservaMs: number): Promise<OutboxRow[]> {
    const pendientes = this.db
      .select({ id: outboxEvents.id })
      .from(outboxEvents)
      .where(
        and(
          isNull(outboxEvents.published_at),
          lte(outboxEvents.next_attempt_at, sql`now()`),
        ),
      )
      .orderBy(asc(outboxEvents.created_at))
      .limit(limite)
      .for('update', { skipLocked: true });

    const filas = await this.db
      .update(outboxEvents)
      .set({
        next_attempt_at: dentroDe(reservaMs),
        attempts: sql`${outboxEvents.attempts} + 1`,
      })
      .where(inArray(outboxEvents.id, pendientes))
      .returning();
    // RETURNING no garantiza orden.
    return filas.sort(
      (a, b) => a.created_at.getTime() - b.created_at.getTime(),
    );
  }

  async marcarPublicado(id: string): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ published_at: sql`now()`, last_error: null })
      .where(eq(outboxEvents.id, id));
  }

  async registrarFallo(
    id: string,
    error: string,
    esperaMs: number,
  ): Promise<void> {
    await this.db
      .update(outboxEvents)
      .set({ last_error: error, next_attempt_at: dentroDe(esperaMs) })
      .where(eq(outboxEvents.id, id));
  }

  /** Devuelve filas reservadas que no se llegaron a intentar. */
  async liberar(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .update(outboxEvents)
      .set({
        next_attempt_at: sql`now()`,
        attempts: sql`${outboxEvents.attempts} - 1`,
      })
      .where(inArray(outboxEvents.id, ids));
  }
}
