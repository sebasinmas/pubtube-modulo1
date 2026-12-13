import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { EventEnvelope, PublishContext } from './event-envelope.js';
import { lineaLog } from './messaging.utils.js';
import { OutboxRelayService } from './outbox-relay.service.js';
import { OutboxRepository } from './outbox.repository.js';
import { RabbitmqPublisher } from './rabbitmq.publisher.js';

const EVENT_SOURCE = 'module1-content';
const EVENT_VERSION = 1;

@Injectable()
export class MessageBrokerService implements OnApplicationShutdown {
  private readonly logger = new Logger(MessageBrokerService.name);
  private cerrando = false;

  constructor(
    private readonly outbox: OutboxRepository,
    private readonly relay: OutboxRelayService,
    private readonly publisher: RabbitmqPublisher,
  ) {}

  /*
    Registra el evento en el outbox; el envío a RabbitMQ lo hace el relay
    después del commit. `eventType` es también la routing key. Quien persista
    un cambio de dominio debe pasar `context.tx` para que ambos sean atómicos.
  */
  async publish<T extends Record<string, unknown>>(
    eventType: string,
    payload: T,
    context: PublishContext = {},
  ): Promise<EventEnvelope<T>> {
    if (this.cerrando) {
      throw new Error('La mensajería se está cerrando: evento no aceptado');
    }
    const correlationId = context.correlationId ?? randomUUID();
    const envelope: EventEnvelope<T> = {
      id: randomUUID(),
      type: eventType,
      version: EVENT_VERSION,
      timestamp: new Date().toISOString(),
      correlationId,
      causationId: context.causationId ?? correlationId,
      source: EVENT_SOURCE,
      payload,
    };

    await this.outbox.insertar(envelope, context.tx);
    this.logger.log(
      lineaLog('evento_registrado', {
        messageId: envelope.id,
        routingKey: eventType,
        correlationId,
      }),
    );
    // Con tx la fila aún no es visible: la recoge el siguiente sondeo.
    if (!context.tx) this.relay.despertar();
    return envelope;
  }

  // Orden: dejar de aceptar → parar el relay → confirms → canal y conexión.
  async onApplicationShutdown(): Promise<void> {
    this.cerrando = true;
    await this.relay.detener();
    await this.publisher.cerrar();
  }
}
