import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { connect, type Options } from 'amqplib';
import type { EventEnvelope } from './event-envelope.js';
import type { RabbitmqConfig } from './rabbitmq.config.js';
import { RabbitmqPublisher } from './rabbitmq.publisher.js';

vi.mock('amqplib', () => ({ connect: vi.fn() }));

type Confirmacion = (error: Error | null) => void;

interface Enviado {
  exchange: string;
  routingKey: string;
  content: Buffer;
  options: Options.Publish;
  confirmar: Confirmacion;
}

/** Canal de confirmación falso: el test decide cuándo (y cómo) confirma. */
class CanalFalso extends EventEmitter {
  readonly enviados: Enviado[] = [];
  /** Valor que devuelve publish(): false simula backpressure. */
  acepta = true;
  assertExchange = vi.fn().mockResolvedValue({});
  close = vi.fn().mockResolvedValue(undefined);
  publish = vi.fn(
    (
      exchange: string,
      routingKey: string,
      content: Buffer,
      options: Options.Publish,
      confirmar: Confirmacion,
    ): boolean => {
      this.enviados.push({
        exchange,
        routingKey,
        content,
        options,
        confirmar,
      });
      return this.acepta;
    },
  );
}

class ConexionFalsa extends EventEmitter {
  readonly canal = new CanalFalso();
  createConfirmChannel = vi.fn(() => Promise.resolve(this.canal));
  close = vi.fn().mockResolvedValue(undefined);
}

const CONFIG: RabbitmqConfig = {
  url: 'amqp://host-de-prueba',
  destino: 'host-de-prueba:5672/%2F',
  exchange: 'pubtube.events',
  confirmTimeoutMs: 5000,
  reconnectMaxMs: 8000,
  shutdownTimeoutMs: 3000,
  outboxPollMs: 1000,
};

const EVENTO: EventEnvelope = {
  id: '11111111-1111-4111-8111-111111111111',
  type: 'm1.video.uploaded',
  version: 1,
  timestamp: '2026-06-15T12:00:00.000Z',
  correlationId: 'corr-1',
  causationId: 'cause-1',
  source: 'module1-content',
  payload: { contentId: 'c1' },
};

// En amqplib 2 connect está sobrecargado: se fija la firma sin recuperación.
const conectar = connect as unknown as Mock<(url: string) => Promise<unknown>>;

describe('RabbitmqPublisher', () => {
  let conexiones: ConexionFalsa[];
  let publisher: RabbitmqPublisher;

  const ultima = () => conexiones[conexiones.length - 1];
  const avanzar = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  /** Arranca el publicador y deja que la conexión inicial termine. */
  async function arrancar(): Promise<void> {
    publisher.onModuleInit();
    await avanzar(0);
  }

  /** Resultado observable de un envío sin dejar rechazos sin manejar. */
  function observar(envio: Promise<void>) {
    const estado = { valor: 'pendiente' };
    void envio.then(
      () => {
        estado.valor = 'ok';
      },
      (error: Error) => {
        estado.valor = error.message;
      },
    );
    return estado;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // Jitter al máximo: la espera es exactamente la base exponencial.
    vi.spyOn(Math, 'random').mockReturnValue(1);
    conexiones = [];
    conectar.mockReset();
    conectar.mockImplementation(() => {
      const conexion = new ConexionFalsa();
      conexiones.push(conexion);
      return Promise.resolve(conexion);
    });
    publisher = new RabbitmqPublisher(CONFIG);
  });

  describe('conexión', () => {
    it('declara solo el exchange topic durable y avisa a los oyentes', async () => {
      const oyente = vi.fn();
      publisher.alConectar(oyente);

      await arrancar();

      expect(ultima().canal.assertExchange).toHaveBeenCalledExactlyOnceWith(
        'pubtube.events',
        'topic',
        { durable: true },
      );
      expect(publisher.conectado).toBe(true);
      expect(oyente).toHaveBeenCalledOnce();
    });

    it('no bloquea el arranque y reintenta con backoff creciente hasta el tope', async () => {
      conectar.mockRejectedValue(new Error('ECONNREFUSED'));

      expect(() => publisher.onModuleInit()).not.toThrow();
      await avanzar(0);
      expect(conectar).toHaveBeenCalledTimes(1);

      // 1 s, 2 s, 4 s, 8 s y de ahí en adelante el tope de 8 s.
      for (const [indice, espera] of [1000, 2000, 4000, 8000, 8000].entries()) {
        await avanzar(espera - 1);
        expect(conectar).toHaveBeenCalledTimes(indice + 1);
        await avanzar(1);
        expect(conectar).toHaveBeenCalledTimes(indice + 2);
      }
      expect(publisher.conectado).toBe(false);
    });

    it('aplica jitter por debajo de la base exponencial', async () => {
      vi.mocked(Math.random).mockReturnValue(0);
      conectar.mockRejectedValue(new Error('ECONNREFUSED'));

      await arrancar();
      await avanzar(500);

      expect(conectar).toHaveBeenCalledTimes(2);
    });

    it.each([
      [
        'error de la conexión',
        (c: ConexionFalsa) => c.emit('error', new Error('x')),
      ],
      ['cierre de la conexión', (c: ConexionFalsa) => c.emit('close')],
      [
        'error del canal',
        (c: ConexionFalsa) => c.canal.emit('error', new Error('x')),
      ],
      ['cierre del canal', (c: ConexionFalsa) => c.canal.emit('close')],
    ])('ante un %s reconecta y redeclara el exchange', async (_caso, caer) => {
      const oyente = vi.fn();
      publisher.alConectar(oyente);
      await arrancar();
      const primera = ultima();

      caer(primera);
      expect(publisher.conectado).toBe(false);
      await avanzar(1000);

      expect(conectar).toHaveBeenCalledTimes(2);
      expect(ultima()).not.toBe(primera);
      expect(ultima().canal.assertExchange).toHaveBeenCalledOnce();
      expect(publisher.conectado).toBe(true);
      expect(oyente).toHaveBeenCalledTimes(2);
    });

    it('varios eventos de una misma caída provocan un solo reintento', async () => {
      await arrancar();
      const primera = ultima();

      primera.canal.emit('error', new Error('x'));
      primera.canal.emit('close');
      primera.emit('error', new Error('x'));
      primera.emit('close');
      await avanzar(60_000);

      expect(conectar).toHaveBeenCalledTimes(2);
    });

    it('si falla la declaración del exchange cierra la conexión y reintenta', async () => {
      const rota = new ConexionFalsa();
      rota.canal.assertExchange.mockRejectedValue(
        new Error('PRECONDITION_FAILED'),
      );
      conectar.mockResolvedValueOnce(rota);

      await arrancar();
      expect(publisher.conectado).toBe(false);
      expect(rota.close).toHaveBeenCalled();

      await avanzar(1000);
      expect(publisher.conectado).toBe(true);
    });
  });

  describe('publicación con confirmación', () => {
    beforeEach(arrancar);

    it('publica persistente, enrutable y con los metadatos de correlación', async () => {
      const estado = observar(publisher.publicar(EVENTO));
      const [enviado] = ultima().canal.enviados;

      expect(enviado.exchange).toBe('pubtube.events');
      expect(enviado.routingKey).toBe('m1.video.uploaded');
      expect(JSON.parse(enviado.content.toString())).toEqual(EVENTO);
      expect(enviado.options).toEqual({
        persistent: true,
        mandatory: true,
        contentType: 'application/json',
        contentEncoding: 'utf-8',
        messageId: EVENTO.id,
        timestamp: Date.parse(EVENTO.timestamp) / 1000,
        correlationId: 'corr-1',
        type: 'm1.video.uploaded',
        appId: 'module1-content',
        headers: {
          'x-correlation-id': 'corr-1',
          'x-causation-id': 'cause-1',
          'x-event-version': 1,
        },
      });

      await avanzar(0);
      expect(estado.valor).toBe('pendiente');
      enviado.confirmar(null);
      await avanzar(0);
      expect(estado.valor).toBe('ok');
    });

    it('rechaza ante un nack del broker', async () => {
      const estado = observar(publisher.publicar(EVENTO));

      ultima().canal.enviados[0].confirmar(new Error('message nacked'));
      await avanzar(0);

      expect(estado.valor).toBe('Nack del broker: message nacked');
    });

    it('rechaza si la confirmación no llega a tiempo', async () => {
      const estado = observar(publisher.publicar(EVENTO));

      await avanzar(4999);
      expect(estado.valor).toBe('pendiente');
      await avanzar(1);

      expect(estado.valor).toBe('Timeout esperando la confirmación');
    });

    it('rechaza si el canal se cierra antes de confirmar', async () => {
      const estado = observar(publisher.publicar(EVENTO));

      ultima().canal.emit('close');
      await avanzar(0);

      expect(estado.valor).toBe('Canal cerrado antes de la confirmación');
    });

    it('rechaza un mensaje que el broker devuelve por no enrutable', async () => {
      const estado = observar(publisher.publicar(EVENTO));
      const { canal } = ultima();

      // basic.return llega antes que basic.ack.
      canal.emit('return', { properties: { messageId: EVENTO.id } });
      canal.enviados[0].confirmar(null);
      await avanzar(0);

      expect(estado.valor).toBe('Mensaje no enrutable: ninguna cola ligada');
    });

    it('con backpressure espera el drain además de la confirmación', async () => {
      const { canal } = ultima();
      canal.acepta = false;
      const estado = observar(publisher.publicar(EVENTO));

      canal.enviados[0].confirmar(null);
      await avanzar(0);
      expect(estado.valor).toBe('pendiente');

      canal.emit('drain');
      await avanzar(0);
      expect(estado.valor).toBe('ok');
    });

    it('rechaza sin conexión', async () => {
      ultima().emit('close');

      await expect(publisher.publicar(EVENTO)).rejects.toThrow(
        'Sin conexión con RabbitMQ',
      );
    });
  });

  describe('cierre', () => {
    beforeEach(arrancar);

    it('espera los confirms en vuelo y cierra canal y luego conexión', async () => {
      const conexion = ultima();
      const estado = observar(publisher.publicar(EVENTO));

      const cierre = publisher.cerrar();
      await avanzar(100);
      expect(conexion.canal.close).not.toHaveBeenCalled();

      conexion.canal.enviados[0].confirmar(null);
      await cierre;

      expect(estado.valor).toBe('ok');
      expect(conexion.canal.close.mock.invocationCallOrder[0]).toBeLessThan(
        conexion.close.mock.invocationCallOrder[0],
      );
    });

    it('no espera más que el plazo de cierre', async () => {
      const conexion = ultima();
      observar(publisher.publicar(EVENTO));

      const cierre = publisher.cerrar();
      await avanzar(3000);
      await cierre;

      expect(conexion.close).toHaveBeenCalled();
    });

    it('no reconecta tras cerrar', async () => {
      const conexion = ultima();

      await publisher.cerrar();
      conexion.emit('close');
      await avanzar(60_000);

      expect(conectar).toHaveBeenCalledTimes(1);
    });
  });
});
