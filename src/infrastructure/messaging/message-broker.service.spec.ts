import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { MessageBrokerService } from './message-broker.service.js';
import type { OutboxRelayService } from './outbox-relay.service.js';
import type { OutboxRepository } from './outbox.repository.js';
import type { RabbitmqPublisher } from './rabbitmq.publisher.js';
import type { DrizzleTx } from '../../db/types.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

  it('envuelve el payload en un EventEnvelope completo y lo registra en el outbox', async () => {
    const envelope = await broker.publish('m1.video.uploaded', {
      contentId: 'c1',
    });

    expect(envelope).toEqual({
      id: expect.stringMatching(UUID_REGEX) as string,
      type: 'm1.video.uploaded',
      version: 1,
      timestamp: expect.any(String) as string,
      correlationId: expect.stringMatching(UUID_REGEX) as string,
      causationId: envelope.correlationId,
      source: 'module1-content',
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

  it('propaga el correlationId recibido y lo usa como causationId por defecto', async () => {
    const envelope = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: 'corr-1' },
    );

    expect(envelope.correlationId).toBe('corr-1');
    expect(envelope.causationId).toBe('corr-1');
  });

  it('respeta un causationId explícito', async () => {
    const envelope = await broker.publish(
      'm1.video.uploaded',
      {},
      { correlationId: 'corr-1', causationId: 'evt-0' },
    );

    expect(envelope.causationId).toBe('evt-0');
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
