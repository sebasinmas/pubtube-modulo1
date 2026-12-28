import { describe, it, expect } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { construirRabbitmqConfig, validarEntorno } from './rabbitmq.config.js';

const BASE = {
  RABBITMQ_HOST: 'rabbitmq',
  RABBITMQ_USER: 'usuario@m1',
  RABBITMQ_PASSWORD: 'cl:ve/con?símbolos',
};

describe('configuración de RabbitMQ', () => {
  it('aplica valores por defecto y convierte los números', () => {
    expect(
      validarEntorno({ ...BASE, RABBITMQ_PORT: '5673', OTRA: 'se conserva' }),
    ).toMatchObject({
      RABBITMQ_PORT: 5673,
      RABBITMQ_VHOST: '/',
      RABBITMQ_EXCHANGE: 'pubtube.events',
      OTRA: 'se conserva',
    });
  });

  it.each(['RABBITMQ_HOST', 'RABBITMQ_USER', 'RABBITMQ_PASSWORD'] as const)(
    'no arranca sin %s',
    (variable) => {
      expect(() => validarEntorno({ ...BASE, [variable]: undefined })).toThrow(
        variable === 'RABBITMQ_PASSWORD' ? 'RABBITMQ_PASS' : variable,
      );
    },
  );

  it('acepta RABBITMQ_PASS (convención de M2) sin requerir RABBITMQ_PASSWORD', () => {
    const variables = validarEntorno({
      RABBITMQ_HOST: BASE.RABBITMQ_HOST,
      RABBITMQ_USER: BASE.RABBITMQ_USER,
      RABBITMQ_PASS: BASE.RABBITMQ_PASSWORD,
    });
    const config = construirRabbitmqConfig({
      get: (nombre: string) => variables[nombre],
      getOrThrow: (nombre: string) => variables[nombre],
    } as unknown as ConfigService);

    expect(config.url).toBe(
      'amqp://usuario%40m1:cl%3Ave%2Fcon%3Fs%C3%ADmbolos@rabbitmq:5672/%2F?heartbeat=30',
    );
  });

  it('rechaza un puerto inválido sin filtrar la contraseña', () => {
    const validar = () =>
      validarEntorno({ ...BASE, RABBITMQ_PORT: 'no-es-un-puerto' });

    expect(validar).toThrow('RABBITMQ_PORT');
    expect(validar).not.toThrow(BASE.RABBITMQ_PASSWORD);
  });

  it('codifica usuario, contraseña y vhost en la URL y los omite del destino', () => {
    const variables = validarEntorno(BASE);
    // Doble de ConfigService: el real consultaría antes process.env.
    const config = construirRabbitmqConfig({
      get: (nombre: string) => variables[nombre],
      getOrThrow: (nombre: string) => variables[nombre],
    } as unknown as ConfigService);

    expect(config.url).toBe(
      'amqp://usuario%40m1:cl%3Ave%2Fcon%3Fs%C3%ADmbolos@rabbitmq:5672/%2F?heartbeat=30',
    );
    expect(config.destino).toBe('rabbitmq:5672/%2F');
  });
});
