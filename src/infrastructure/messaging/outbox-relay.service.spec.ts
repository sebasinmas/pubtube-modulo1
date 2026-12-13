import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import type { OutboxRow } from '../../db/schema.js';
import { OutboxRelayService, TAMANO_LOTE } from './outbox-relay.service.js';
import type { OutboxRepository } from './outbox.repository.js';
import type { RabbitmqConfig } from './rabbitmq.config.js';
import type { RabbitmqPublisher } from './rabbitmq.publisher.js';

const CONFIG: RabbitmqConfig = {
  url: 'amqp://host-de-prueba',
  destino: 'host-de-prueba:5672/%2F',
  exchange: 'pubtube.events',
  confirmTimeoutMs: 5000,
  reconnectMaxMs: 8000,
  shutdownTimeoutMs: 3000,
  outboxPollMs: 1000,
};

function fila(id: string, attempts = 1): OutboxRow {
  return {
    id,
    routing_key: 'm1.video.uploaded',
    envelope: { id, type: 'm1.video.uploaded' },
    attempts,
    next_attempt_at: new Date(0),
    published_at: null,
    last_error: null,
    created_at: new Date(0),
  };
}

describe('OutboxRelayService', () => {
  let repo: {
    reclamar: Mock<OutboxRepository['reclamar']>;
    marcarPublicado: Mock<OutboxRepository['marcarPublicado']>;
    registrarFallo: Mock<OutboxRepository['registrarFallo']>;
    liberar: Mock<OutboxRepository['liberar']>;
  };
  let publicar: Mock<RabbitmqPublisher['publicar']>;
  let publisher: {
    conectado: boolean;
    publicar: Mock<RabbitmqPublisher['publicar']>;
    alConectar: Mock<RabbitmqPublisher['alConectar']>;
  };
  let relay: OutboxRelayService;

  const avanzar = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    repo = {
      reclamar: vi.fn<OutboxRepository['reclamar']>().mockResolvedValue([]),
      marcarPublicado: vi
        .fn<OutboxRepository['marcarPublicado']>()
        .mockResolvedValue(),
      registrarFallo: vi
        .fn<OutboxRepository['registrarFallo']>()
        .mockResolvedValue(),
      liberar: vi.fn<OutboxRepository['liberar']>().mockResolvedValue(),
    };
    publicar = vi.fn<RabbitmqPublisher['publicar']>().mockResolvedValue();
    publisher = {
      conectado: true,
      publicar,
      alConectar: vi.fn<RabbitmqPublisher['alConectar']>(),
    };
    relay = new OutboxRelayService(
      repo as unknown as OutboxRepository,
      publisher as unknown as RabbitmqPublisher,
      CONFIG,
    );
    relay.onModuleInit();
  });

  it('publica los pendientes en cada sondeo y los marca como enviados', async () => {
    repo.reclamar.mockResolvedValueOnce([fila('a'), fila('b')]);

    await avanzar(1000);

    expect(publicar.mock.calls.map(([e]) => e.id)).toEqual(['a', 'b']);
    expect(repo.marcarPublicado.mock.calls).toEqual([['a'], ['b']]);
    expect(repo.registrarFallo).not.toHaveBeenCalled();
  });

  it('sin conexión no reclama (no gasta intentos)', async () => {
    publisher.conectado = false;

    await avanzar(5000);

    expect(repo.reclamar).not.toHaveBeenCalled();
  });

  it('reanuda los pendientes en cuanto el publicador reconecta', async () => {
    repo.reclamar.mockResolvedValueOnce([fila('a')]);
    const [[alConectar]] = publisher.alConectar.mock.calls;

    alConectar();
    await avanzar(0);

    expect(repo.marcarPublicado).toHaveBeenCalledWith('a');
  });

  it.each([
    ['nack', 'Nack del broker: message nacked'],
    ['timeout', 'Timeout esperando la confirmación'],
  ])(
    'ante un %s deja el evento pendiente con backoff, sin perderlo',
    async (_caso, mensaje) => {
      repo.reclamar.mockResolvedValueOnce([fila('a', 3), fila('b')]);
      publicar.mockRejectedValueOnce(new Error(mensaje));

      await avanzar(1000);

      expect(repo.registrarFallo).toHaveBeenCalledExactlyOnceWith(
        'a',
        mensaje,
        4000,
      );
      // El fallo de uno no bloquea al siguiente.
      expect(repo.marcarPublicado.mock.calls).toEqual([['b']]);
    },
  );

  it('nunca descarta: tras muchos intentos reprograma con el tope de espera', async () => {
    repo.reclamar.mockResolvedValueOnce([fila('a', 500)]);
    publicar.mockRejectedValueOnce(new Error('x'));

    await avanzar(1000);

    expect(repo.registrarFallo).toHaveBeenCalledWith('a', 'x', 8000);
    expect(repo.marcarPublicado).not.toHaveBeenCalled();
  });

  it('sigue reclamando mientras los lotes lleguen llenos', async () => {
    const lleno = Array.from({ length: TAMANO_LOTE }, (_, i) => fila(`${i}`));
    repo.reclamar.mockResolvedValueOnce(lleno);

    await avanzar(1000);

    expect(repo.reclamar).toHaveBeenCalledTimes(2);
  });

  it('un error de base de datos no detiene el sondeo', async () => {
    repo.reclamar.mockRejectedValueOnce(new Error('BD caída'));

    await avanzar(2000);

    expect(repo.reclamar).toHaveBeenCalledTimes(2);
  });

  it('no solapa ciclos mientras espera una confirmación', async () => {
    repo.reclamar.mockResolvedValueOnce([fila('a')]);
    publicar.mockReturnValueOnce(new Promise<void>(() => undefined));

    await avanzar(5000);

    expect(repo.reclamar).toHaveBeenCalledTimes(1);
  });

  it('al detenerse espera el envío en curso y libera lo no intentado', async () => {
    repo.reclamar.mockResolvedValueOnce([fila('a'), fila('b')]);
    let confirmar: () => void = () => undefined;
    publicar.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        confirmar = resolve;
      }),
    );
    await avanzar(1000);

    const parada = relay.detener();
    confirmar();
    await parada;

    expect(repo.marcarPublicado.mock.calls).toEqual([['a']]);
    expect(repo.liberar).toHaveBeenCalledWith(['b']);
    await avanzar(5000);
    expect(repo.reclamar).toHaveBeenCalledTimes(1);
  });
});
