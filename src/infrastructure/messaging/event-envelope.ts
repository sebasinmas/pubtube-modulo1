import type { DrizzleTx } from '../../db/types.js';

export interface EventEnvelope<T = Record<string, unknown>> {
  id: string;
  type: string;
  version: number;
  timestamp: string;
  correlationId: string;
  causationId: string | null;
  source: string;
  payload: T;
}

export interface PublishContext {
  correlationId?: string;
  causationId?: string | null;
  /** Versión del contrato específica del tipo de evento; por defecto, 1. */
  eventVersion?: number;
  /** Transacción en la que registrar el evento junto al cambio de dominio. */
  tx?: DrizzleTx;
}
