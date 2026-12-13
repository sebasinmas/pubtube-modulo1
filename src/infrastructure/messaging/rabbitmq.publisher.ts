import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { connect, type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { EventEnvelope } from './event-envelope.js';
import {
  describirError,
  esperarConLimite,
  lineaLog,
} from './messaging.utils.js';
import type { RabbitmqConfig } from './rabbitmq.config.js';

const BACKOFF_INICIAL_MS = 1000;
const TIMEOUT_CONEXION_MS = 10_000;

/*
  Conexión AMQP persistente con publisher confirms. Solo declara el exchange:
  las colas y los bindings pertenecen a los consumidores (M2/M4).
*/
@Injectable()
export class RabbitmqPublisher implements OnModuleInit {
  private readonly logger = new Logger(RabbitmqPublisher.name);
  private conexion?: ChannelModel;
  private canal?: ConfirmChannel;
  private reintento?: NodeJS.Timeout;
  private intento = 0;
  private conectando = false;
  private cerrado = false;
  private readonly enVuelo = new Set<Promise<void>>();
  /** messageId de los mensajes que el broker devolvió por no enrutables. */
  private readonly devueltos = new Set<string>();
  private readonly oyentes: Array<() => void> = [];

  constructor(
    @Inject('RABBITMQ_CONFIG') private readonly config: RabbitmqConfig,
  ) {}

  get conectado(): boolean {
    return this.canal !== undefined;
  }

  alConectar(oyente: () => void): void {
    this.oyentes.push(oyente);
  }

  // No se espera: la API debe arrancar aunque el broker aún no esté.
  onModuleInit(): void {
    void this.conectar();
  }

  /** Resuelve solo cuando el broker confirma (ack) el mensaje. */
  publicar(envelope: EventEnvelope): Promise<void> {
    const canal = this.canal;
    if (!canal) {
      return Promise.reject(new Error('Sin conexión con RabbitMQ'));
    }
    const envio = this.enviar(canal, envelope);
    this.enVuelo.add(envio);
    const retirar = () => {
      this.enVuelo.delete(envio);
    };
    void envio.then(retirar, retirar);
    return envio;
  }

  /** Espera los confirms en vuelo y cierra canal y conexión, en ese orden. */
  async cerrar(): Promise<void> {
    this.cerrado = true;
    clearTimeout(this.reintento);

    const plazo = this.config.shutdownTimeoutMs;
    const confirmados = await esperarConLimite(
      Promise.allSettled(this.enVuelo),
      plazo,
    );
    if (!confirmados) {
      this.logger.error(
        lineaLog('cierre_con_confirms_pendientes', {
          pendientes: this.enVuelo.size,
        }),
      );
    }

    const { canal, conexion } = this;
    this.canal = undefined;
    this.conexion = undefined;
    if (canal) await esperarConLimite(canal.close(), plazo);
    if (conexion) await esperarConLimite(conexion.close(), plazo);
    this.logger.log(
      lineaLog('desconectado', { motivo: 'cierre_de_la_aplicacion' }),
    );
  }

  private async conectar(): Promise<void> {
    if (this.cerrado || this.conectando || this.canal) return;
    this.conectando = true;
    let conexion: ChannelModel | undefined;
    try {
      conexion = await connect(this.config.url, {
        timeout: TIMEOUT_CONEXION_MS,
      });
      const actual = conexion;
      // Sin oyente de "error", EventEmitter tumbaría el proceso.
      actual.on('error', (error: Error) =>
        this.perderConexion(actual, 'error_conexion', error),
      );
      actual.on('close', (error?: Error) =>
        this.perderConexion(actual, 'conexion_cerrada', error),
      );

      const canal = await actual.createConfirmChannel();
      canal.on('error', (error: Error) =>
        this.perderConexion(actual, 'error_canal', error),
      );
      canal.on('close', () => this.perderConexion(actual, 'canal_cerrado'));
      canal.on('return', (mensaje) => {
        const messageId: unknown = mensaje.properties.messageId;
        if (typeof messageId === 'string') this.devueltos.add(messageId);
      });
      await canal.assertExchange(this.config.exchange, 'topic', {
        durable: true,
      });

      if (this.cerrado) {
        await esperarConLimite(actual.close(), this.config.shutdownTimeoutMs);
        return;
      }
      this.conexion = actual;
      this.canal = canal;
      this.intento = 0;
      this.logger.log(
        lineaLog('conectado', {
          destino: this.config.destino,
          exchange: this.config.exchange,
        }),
      );
      for (const oyente of this.oyentes) oyente();
    } catch (error) {
      this.logger.error(
        lineaLog('error_al_conectar', {
          destino: this.config.destino,
          attempt: this.intento + 1,
          error: describirError(error),
        }),
      );
      if (conexion) this.descartar(conexion);
      this.programarReconexion();
    } finally {
      this.conectando = false;
    }
  }

  private perderConexion(
    conexion: ChannelModel,
    motivo: string,
    error?: Error,
  ): void {
    // Una caída emite varios eventos (error y close, canal y conexión): solo
    // el primero de la conexión vigente dispara la reconexión.
    if (this.conexion !== conexion) return;
    this.conexion = undefined;
    this.canal = undefined;
    this.logger.warn(
      lineaLog('desconectado', {
        motivo,
        error: error ? describirError(error) : undefined,
      }),
    );
    this.descartar(conexion);
    this.programarReconexion();
  }

  private descartar(conexion: ChannelModel): void {
    // Puede estar ya cerrada: el rechazo (o el throw) no aporta nada.
    void (async () => {
      await conexion.close();
    })().catch(() => undefined);
  }

  private programarReconexion(): void {
    if (this.cerrado || this.reintento) return;
    this.intento += 1;
    const base = Math.min(
      this.config.reconnectMaxMs,
      BACKOFF_INICIAL_MS * 2 ** (this.intento - 1),
    );
    // Jitter: entre el 50 % y el 100 % de la base, nunca sobre el tope.
    const esperaMs = Math.round(base / 2 + (Math.random() * base) / 2);
    this.logger.warn(
      lineaLog('reintento_conexion', { attempt: this.intento, esperaMs }),
    );
    this.reintento = setTimeout(() => {
      this.reintento = undefined;
      void this.conectar();
    }, esperaMs);
  }

  private enviar(
    canal: ConfirmChannel,
    envelope: EventEnvelope,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let confirmado = false;
      let drenado = false;
      let terminado = false;

      const terminar = (error?: Error) => {
        if (terminado) return;
        terminado = true;
        clearTimeout(temporizador);
        canal.off('drain', alDrenar);
        canal.off('close', alCerrar);
        this.devueltos.delete(envelope.id);
        if (error) reject(error);
        else resolve();
      };
      const resolverSiListo = () => {
        if (confirmado && drenado) terminar();
      };
      const alDrenar = () => {
        drenado = true;
        resolverSiListo();
      };
      const alCerrar = () =>
        terminar(new Error('Canal cerrado antes de la confirmación'));
      const temporizador = setTimeout(
        () => terminar(new Error('Timeout esperando la confirmación')),
        this.config.confirmTimeoutMs,
      );
      canal.once('close', alCerrar);

      try {
        drenado = canal.publish(
          this.config.exchange,
          envelope.type,
          Buffer.from(JSON.stringify(envelope)),
          {
            persistent: true,
            // Sin cola ligada, el broker confirmaría y descartaría el mensaje.
            mandatory: true,
            contentType: 'application/json',
            contentEncoding: 'utf-8',
            messageId: envelope.id,
            timestamp: Math.floor(Date.parse(envelope.timestamp) / 1000),
            correlationId: envelope.correlationId,
            type: envelope.type,
            appId: envelope.source,
            headers: {
              'x-correlation-id': envelope.correlationId,
              'x-causation-id': envelope.causationId,
              'x-event-version': envelope.version,
            },
          },
          (error: Error | null) => {
            if (error) {
              terminar(new Error(`Nack del broker: ${error.message}`));
            } else if (this.devueltos.has(envelope.id)) {
              terminar(new Error('Mensaje no enrutable: ninguna cola ligada'));
            } else {
              confirmado = true;
              resolverSiListo();
            }
          },
        );
        // Backpressure: el envío no termina hasta que el canal se drene.
        if (!drenado) canal.once('drain', alDrenar);
      } catch (error) {
        terminar(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
