import type { ConfigService } from '@nestjs/config';
import { plainToInstance, Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  validateSync,
} from 'class-validator';

/*
  Esquema de las variables de entorno de la mensajería. Las credenciales y el
  host no tienen valor por defecto: sin ellos la aplicación no arranca.
*/
class VariablesRabbitmq {
  @IsString()
  @IsNotEmpty()
  RABBITMQ_HOST!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(65535)
  RABBITMQ_PORT: number = 5672;

  @IsString()
  @IsNotEmpty()
  RABBITMQ_VHOST: string = '/';

  @IsString()
  @IsNotEmpty()
  RABBITMQ_USER!: string;

  @IsString()
  @IsNotEmpty()
  RABBITMQ_PASS!: string;

  @IsString()
  @IsNotEmpty()
  RABBITMQ_EXCHANGE: string = 'pubtube.events';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  RABBITMQ_CONFIRM_TIMEOUT_MS: number = 5000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  RABBITMQ_HEARTBEAT_S: number = 30;

  @Type(() => Number)
  @IsInt()
  @Min(1000)
  RABBITMQ_RECONNECT_MAX_MS: number = 30000;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  RABBITMQ_SHUTDOWN_TIMEOUT_MS: number = 10000;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  OUTBOX_POLL_MS: number = 1000;
}

export interface RabbitmqConfig {
  url: string;
  /** Destino sin credenciales, apto para los logs. */
  destino: string;
  exchange: string;
  confirmTimeoutMs: number;
  reconnectMaxMs: number;
  shutdownTimeoutMs: number;
  outboxPollMs: number;
}

/** Función `validate` de ConfigModule: lanza si el entorno no es válido. */
export function validarEntorno(
  entorno: Record<string, unknown>,
): Record<string, unknown> {
  // M2 usa RABBITMQ_PASS; se conserva compatibilidad con RABBITMQ_PASSWORD.
  const normalizado: Record<string, unknown> = { ...entorno };
  if (!normalizado.RABBITMQ_PASS && normalizado.RABBITMQ_PASSWORD) {
    normalizado.RABBITMQ_PASS = normalizado.RABBITMQ_PASSWORD;
  }
  const variables = plainToInstance(VariablesRabbitmq, normalizado);
  const errores = validateSync(variables, { whitelist: false });
  if (errores.length > 0) {
    // Solo nombres de variables: nunca sus valores (hay credenciales).
    const nombres = errores.map((error) => error.property).join(', ');
    throw new Error(`Configuración inválida o ausente: ${nombres}`);
  }
  return { ...normalizado, ...variables };
}

export function construirRabbitmqConfig(config: ConfigService): RabbitmqConfig {
  const texto = (nombre: keyof VariablesRabbitmq) =>
    config.getOrThrow<string>(nombre);
  const numero = (nombre: keyof VariablesRabbitmq) =>
    Number(config.getOrThrow<number>(nombre));

  const destino = `${texto('RABBITMQ_HOST')}:${numero('RABBITMQ_PORT')}/${encodeURIComponent(texto('RABBITMQ_VHOST'))}`;
  const usuario = encodeURIComponent(texto('RABBITMQ_USER'));
  const clave = encodeURIComponent(
    config.get<string>('RABBITMQ_PASS') ??
      config.getOrThrow<string>('RABBITMQ_PASSWORD'),
  );

  return {
    url: `amqp://${usuario}:${clave}@${destino}?heartbeat=${numero('RABBITMQ_HEARTBEAT_S')}`,
    destino,
    exchange: texto('RABBITMQ_EXCHANGE'),
    confirmTimeoutMs: numero('RABBITMQ_CONFIRM_TIMEOUT_MS'),
    reconnectMaxMs: numero('RABBITMQ_RECONNECT_MAX_MS'),
    shutdownTimeoutMs: numero('RABBITMQ_SHUTDOWN_TIMEOUT_MS'),
    outboxPollMs: numero('OUTBOX_POLL_MS'),
  };
}
