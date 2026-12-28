import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { MessageBrokerService } from './message-broker.service.js';
import type { OutboxRelayService } from './outbox-relay.service.js';
import type { OutboxRepository } from './outbox.repository.js';
import type { RabbitmqPublisher } from './rabbitmq.publisher.js';
import type { DrizzleTx } from '../../db/types.js';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CORR_UUID = '11111111-1111-4111-8111-111111111111';
const CAUSE_UUID = '22222222-2222-4222-8222-222222222222';

describe('MessageBrokerService', () => {
  let insertar: Mock<OutboxRepository['insertar']>;
  let despertar: Mock<OutboxRelayService['despertar']>;
  let detener: Mock<OutboxRelayService['detener']>;
  let cerrar: Mock<RabbitmqPublisher['cerrar']>;
  let broker: MessageBrokerService;

  beforeEach(() => {
    insertar = vi.fn<OutboxRepository['insertar']>().mockResolvedValue();
    despertar = vi.fn<OutboxRelayService['despertar']>();
    detener = vi.fn<OutboxRelayService['detener']>().mockResolvedValue();
    cerrar = vi.fn<RabbitmqPublisher['cerrar']>().mockResolvedValue();
    broker = new MessageBrokerService(
      { insertar } as unknown as OutboxRepository,
      { despertar, detener } as unknown as OutboxRelayService,
      { cerrar } as unknown as RabbitmqPublisher,
    );
  });

  it('envuelve el payload en un EventEnvelope completo (source module-1 y causationId null) y lo registra en el outbox', async () => {
    const envelope = await broker.publish('m1.video.uploaded', {
      contentId: 'c1',
    });

    expect(envelope).toEqual({
      id: expect.stringMatching(UUID_V4_REGEX) as string,
      type: 'm1.video.uploaded',
      version: 1,
      timestamp: expect.any(String) as string,
      correlationId: expect.stringMatching(UUID_V4_REGEX) as string,
      causationId: null,
      source: 'module-1',
      payload: { contentId: 'c1' },
    });
    expect(new Date(envelope.timestamp).toISOString()).toBe(envelope.timestamp);
    expect(insertar).toHaveBeenCalledExactlyOnceWith(envelope, undefined);
    expect(despertar).toHaveBeenCalledOnce();
  });

  it('con transacción registra dentro de ella y no despierta al relay antes del commit', async () => {
    const tx = {} as DrizzleTx;

    const envelope = await broker.publish('m1.video.uploaded', {}, { tx });

    expect(insertar).toHaveBeenCalledExactlyOnceWith(envelope, tx);
    expect(despertar).not.toHaveBeenCalled();
    expect(envelope).not.toHaveProperty('tx');
  });

  it('permite publicar la versión de contrato 2 sin alterar la routing key ni el correlationId', async () => {
    const envelope = await broker.publish(
      'm1.metadata.updated',
      { ownerId: 'usuario-pruebas-01' },
      { correlationId: CORR_UUID, eventVersion: 2 },
    );

    expect(envelope).toMatchObject({
      type: 'm1.metadata.updated',
      version: 2,
      correlationId: CORR_UUID,
      payload: { ownerId: 'usuario-pruebas-01' },
    });
  });

  it('propaga un correlationId UUID válido y deja causationId en null sin copiar correlationId', async () => {
    const envelope = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: CORR_UUID },
    );

    expect(envelope.correlationId).toBe(CORR_UUID);
    expect(envelope.causationId).toBeNull();
  });

  it('reemplaza un correlationId que no es UUID por un UUID v4 nuevo', async () => {
    const envelope = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: 'no-es-uuid' },
    );

    expect(envelope.correlationId).toMatch(UUID_V4_REGEX);
    expect(envelope.correlationId).not.toBe('no-es-uuid');
    expect(envelope.causationId).toBeNull();
  });

  it('respeta un causationId UUID válido y descarta uno inválido a null', async () => {
    const valido = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: CORR_UUID, causationId: CAUSE_UUID },
    );
    const invalido = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: CORR_UUID, causationId: 'evt-0' },
    );

    expect(valido.causationId).toBe(CAUSE_UUID);
    expect(invalido.causationId).toBeNull();
  });

  it('genera ids distintos para cada evento', async () => {
    const a = await broker.publish('m1.video.uploaded', {});
    const b = await broker.publish('m1.video.uploaded', {});

    expect(a.id).not.toBe(b.id);
    expect(a.correlationId).not.toBe(b.correlationId);
  });

  it('propaga el fallo del outbox: el evento no se da por aceptado', async () => {
    insertar.mockRejectedValueOnce(new Error('BD caída'));

    await expect(broker.publish('m1.video.uploaded', {})).rejects.toThrow(
      'BD caída',
    );
    expect(despertar).not.toHaveBeenCalled();
  });

  it('al cerrar detiene el relay antes de cerrar la conexión y rechaza publicaciones nuevas', async () => {
    await broker.onApplicationShutdown();

    expect(detener.mock.invocationCallOrder[0]).toBeLessThan(
      cerrar.mock.invocationCallOrder[0],
    );
    await expect(broker.publish('m1.video.uploaded', {})).rejects.toThrow(
      'cerrando',
    );
    expect(insertar).not.toHaveBeenCalled();
  });
});
