import { Controller, Get, HttpCode, Optional } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { RabbitmqPublisher } from '../infrastructure/messaging/rabbitmq.publisher.js';

@ApiTags('health')
@Controller()
export class HealthController {
  constructor(@Optional() private readonly publisher?: RabbitmqPublisher) {}

  @Get(['health', 'api/content/health'])
  @HttpCode(200)
  @ApiOkResponse({
    description: 'Estado de salud del Módulo 1 (Gestión de Contenidos)',
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', example: 'ok' },
        service: { type: 'string', example: 'pubtube-modulo1' },
        rabbitmq: { type: 'string', enum: ['up', 'down'], example: 'up' },
        timestamp: { type: 'string', example: '2026-10-06T19:00:00.000Z' },
      },
    },
  })
  check(): {
    status: string;
    service: string;
    rabbitmq: 'up' | 'down';
    timestamp: string;
  } {
    return {
      status: 'ok',
      service: 'pubtube-modulo1',
      rabbitmq: this.publisher?.conectado ? 'up' : 'down',
      timestamp: new Date().toISOString(),
    };
  }
}
