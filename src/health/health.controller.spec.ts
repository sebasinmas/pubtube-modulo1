import { describe, it, expect } from 'vitest';
import type { RabbitmqPublisher } from '../infrastructure/messaging/rabbitmq.publisher.js';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  it('debe responder status ok y metadata del servicio incluso sin broker conectado', () => {
    const controller = new HealthController({
      conectado: false,
    } as unknown as RabbitmqPublisher);
    const result = controller.check();

    expect(result.status).toBe('ok');
    expect(result.service).toBe('pubtube-modulo1');
    expect(result.rabbitmq).toBe('down');
    expect(result.timestamp).toBeDefined();
    expect(new Date(result.timestamp).getTime()).not.toBeNaN();
  });

  it('informa rabbitmq up cuando el publicador está conectado', () => {
    const controller = new HealthController({
      conectado: true,
    } as unknown as RabbitmqPublisher);

    expect(controller.check()).toMatchObject({
      status: 'ok',
      service: 'pubtube-modulo1',
      rabbitmq: 'up',
    });
  });
});
