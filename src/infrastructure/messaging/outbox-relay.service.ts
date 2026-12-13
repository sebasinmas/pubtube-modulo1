import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { OutboxRow } from '../../db/schema.js';
import type { EventEnvelope } from './event-envelope.js';
import {
  describirError,
  esperarConLimite,
  lineaLog,
} from './messaging.utils.js';
import { OutboxRepository } from './outbox.repository.js';
import type { RabbitmqConfig } from './rabbitmq.config.js';
import { RabbitmqPublisher } from './rabbitmq.publisher.js';

export const TAMANO_LOTE = 10;
/** A partir de este intento, cada fallo se registra como error. */
export const INTENTOS_ALERTA = 5;
const MARGEN_RESERVA_MS = 10_000;

/*
  Envía a RabbitMQ los eventos pendientes del outbox. Solo ve filas ya
  confirmadas en PostgreSQL y publica fuera de toda transacción. Nunca
  descarta: reintenta con backoff hasta que el broker confirme.
*/
@Injectable()
export class OutboxRelayService implements OnModuleInit {
  private readonly logger = new Logger(OutboxRelayService.name);
  private sondeo?: NodeJS.Timeout;
  private ciclo?: Promise<void>;
  private otraVuelta = false;
  private detenido = false;

  constructor(
    private readonly outbox: OutboxRepository,
    private readonly publisher: RabbitmqPublisher,
    @Inject('RABBITMQ_CONFIG') private readonly config: RabbitmqConfig,
  ) {}

  onModuleInit(): void {
    this.publisher.alConectar(() => this.despertar());
    this.sondeo = setInterval(() => this.despertar(), this.config.outboxPollMs);
  }

  /** Lanza un ciclo de envío; si ya hay uno, pide una vuelta más. */
  despertar(): void {
    if (this.detenido) return;
    if (this.ciclo) {
      this.otraVuelta = true;
      return;
    }
    this.ciclo = this.drenar().finally(() => {
      this.ciclo = undefined;
      if (this.otraVuelta) {
        this.otraVuelta = false;
        this.despertar();
      }
    });
  }

  async detener(): Promise<void> {
    this.detenido = true;
    clearInterval(this.sondeo);
    if (this.ciclo) {
      await esperarConLimite(this.ciclo, this.config.shutdownTimeoutMs);
    }
  }

  private async drenar(): Promise<void> {
    const reservaMs =
      TAMANO_LOTE * this.config.confirmTimeoutMs + MARGEN_RESERVA_MS;
    try {
      let lote: OutboxRow[];
      do {
        // Sin conexión no se reclama: no se gastan intentos en vano.
        if (this.detenido || !this.publisher.conectado) return;
        lote = await this.outbox.reclamar(TAMANO_LOTE, reservaMs);
        for (const [indice, fila] of lote.entries()) {
          if (this.detenido || !this.publisher.conectado) {
            await this.outbox.liberar(lote.slice(indice).map((f) => f.id));
            return;
          }
          await this.enviar(fila);
        }
      } while (lote.length === TAMANO_LOTE);
    } catch (error) {
      this.logger.error(
        lineaLog('error_outbox', { error: describirError(error) }),
      );
    }
  }

  private async enviar(fila: OutboxRow): Promise<void> {
    const datos = {
      messageId: fila.id,
      routingKey: fila.routing_key,
      attempt: fila.attempts,
    };
    try {
      await this.publisher.publicar(fila.envelope as unknown as EventEnvelope);
    } catch (error) {
      const esperaMs = Math.min(
        this.config.reconnectMaxMs,
        1000 * 2 ** (fila.attempts - 1),
      );
      const linea = lineaLog('publicacion_fallida', {
        ...datos,
        esperaMs,
        error: describirError(error),
      });
      if (fila.attempts >= INTENTOS_ALERTA) this.logger.error(linea);
      else this.logger.warn(linea);
      await this.outbox.registrarFallo(
        fila.id,
        describirError(error),
        esperaMs,
      );
      return;
    }
    // Si esto falla, el evento se reenvía: los consumidores deduplican por id.
    await this.outbox.marcarPublicado(fila.id);
    this.logger.log(lineaLog('publicado', datos));
  }
}
