import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { DatabaseModule } from '../../db/database.module.js';
import { MessageBrokerService } from './message-broker.service.js';
import { OutboxRelayService } from './outbox-relay.service.js';
import { OutboxRepository } from './outbox.repository.js';
import { construirRabbitmqConfig } from './rabbitmq.config.js';
import { RabbitmqPublisher } from './rabbitmq.publisher.js';

// Se expone MessageBroker con el token MESSAGE_BROKER
@Module({
  imports: [ConfigModule, DatabaseModule],
  providers: [
    {
      provide: 'RABBITMQ_CONFIG',
      inject: [ConfigService],
      useFactory: construirRabbitmqConfig,
    },
    OutboxRepository,
    RabbitmqPublisher,
    OutboxRelayService,
    MessageBrokerService,
    { provide: 'MESSAGE_BROKER', useExisting: MessageBrokerService },
  ],
  exports: ['MESSAGE_BROKER', RabbitmqPublisher],
})
export class MessageBrokerModule {}
