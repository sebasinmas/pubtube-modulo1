import { connect, type MessageProperties } from 'amqplib';
import { asc } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../../src/db/schema.js';
import type { EventEnvelope } from '../../../src/infrastructure/messaging/event-envelope.js';

export type Evento = EventEnvelope<Record<string, unknown>>;

export interface Recibido {
  routingKey: string;
  properties: MessageProperties;
  envelope: Evento;
}

/** Variables de RabbitMQ del entorno de pruebas (.env.test). */
function variable(nombre: string): string {
  const valor = process.env[nombre];
  if (!valor) throw new Error(`Falta ${nombre}: ¿se cargó .env.test?`);
  return valor;
}

export async function esperarHasta(
  condicion: () => boolean | Promise<boolean>,
  descripcion: string,
  timeoutMs = 15_000,
): Promise<void> {
  const limite = Date.now() + timeoutMs;
  while (!(await condicion())) {
    if (Date.now() > limite)
      throw new Error(`Timeout esperando ${descripcion}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/*
  Eventos registrados en el outbox, en orden de creación. Se escriben en la
  misma transacción que el cambio: basta leerlos tras la petición, también para
  afirmar que NO hubo evento, sin depender de los tiempos del relay.
*/
export async function eventosDelOutbox(
  db: NodePgDatabase<typeof schema>,
  filtro: { contentId?: string; type?: string } = {},
): Promise<Evento[]> {
  const filas = await db
    .select()
    .from(schema.outboxEvents)
    .orderBy(asc(schema.outboxEvents.created_at));
  return filas
    .map((fila) => fila.envelope as unknown as Evento)
    .filter(
      (evento) =>
        (!filtro.type || evento.type === filtro.type) &&
        (!filtro.contentId || evento.payload.contentId === filtro.contentId),
    );
}

/*
  Consumidor de prueba: cola temporal y exclusiva ligada a "m1.#" (hace las
  veces de las colas de M2/M4). M1 no declara colas en producción.
*/
export interface Escucha {
  /** Mensajes recibidos de un contenido, sin duplicados. */
  de(contentId: string): Recibido[];
  esperar(contentId: string, cantidad?: number): Promise<Recibido[]>;
  cerrar(): Promise<void>;
}

export async function escucharEventos(): Promise<Escucha> {
  const exchange = variable('RABBITMQ_EXCHANGE');
  const conexion = await connect({
    hostname: variable('RABBITMQ_HOST'),
    port: Number(variable('RABBITMQ_PORT')),
    username: variable('RABBITMQ_USER'),
    password: process.env.RABBITMQ_PASS ?? variable('RABBITMQ_PASSWORD'),
    vhost: variable('RABBITMQ_VHOST'),
  });
  const canal = await conexion.createChannel();
  await canal.assertExchange(exchange, 'topic', { durable: true });
  const { queue } = await canal.assertQueue('', { exclusive: true });
  await canal.bindQueue(queue, exchange, 'm1.#');

  const recibidos: Recibido[] = [];
  await canal.consume(
    queue,
    (mensaje) => {
      if (!mensaje) return;
      recibidos.push({
        routingKey: mensaje.fields.routingKey,
        properties: mensaje.properties,
        envelope: JSON.parse(mensaje.content.toString()) as Evento,
      });
    },
    { noAck: true },
  );

  // La entrega es at-least-once: se deduplica por id, como un consumidor real.
  const de = (contentId: string): Recibido[] => [
    ...new Map(
      recibidos
        .filter((r) => r.envelope.payload.contentId === contentId)
        .map((r) => [r.envelope.id, r]),
    ).values(),
  ];

  return {
    de,
    async esperar(contentId: string, cantidad = 1): Promise<Recibido[]> {
      await esperarHasta(
        () => de(contentId).length >= cantidad,
        `${cantidad} evento(s) de ${contentId} en RabbitMQ`,
      );
      return de(contentId);
    },
    cerrar: () => conexion.close(),
  };
}
