import {
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { DatabaseModule } from './db/database.module.js';
import { AuthModule } from './infrastructure/auth/auth.module.js';
import { CorrelationIdMiddleware } from './infrastructure/http/correlation-id.middleware.js';
import { MinioModule } from './infrastructure/minio/minio.module.js';
import { YoutubeService } from './infrastructure/youtube/youtube.service.js';
import { VideoRepository } from './modules/videos/repository/video.repository.js';
import { VideoMetadataService } from './modules/videos/services/video-metadata.service.js';
import { VideoStateService } from './modules/videos/services/video-state.service.js';
import { VideoWorkerService } from './modules/videos/services/video-worker.service.js';
import { VideoCleanupService } from './modules/videos/services/video-cleanup.service.js';
import { ContentQueryService } from './modules/videos/services/content-query.service.js';
import { MessageBrokerModule } from './infrastructure/messaging/message-broker.module.js';
import { validarEntorno } from './infrastructure/messaging/rabbitmq.config.js';
import { VideoUploadController } from './modules/videos/controllers/video-upload.controller.js';
import { VideoMetadataController } from './modules/videos/controllers/video-metadata.controller.js';
import { HealthController } from './health/health.controller.js';
import { VideoThumbnailService } from './modules/videos/services/video-thumbnail.service.js';
import { VideoThumbnailController } from './modules/videos/controllers/video-thumbnail.controller.js';
import { VideoDownloadController } from './modules/videos/controllers/video-download.controller.js';
import { ContentDownloadService } from './modules/videos/services/content-download.service.js';

@Module({
  imports: [
    // El .env lo carga quien arranca el proceso (compose o --env-file).
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      validate: validarEntorno,
    }),
    ScheduleModule.forRoot(),
    HttpModule,
    MinioModule,
    DatabaseModule,
    MessageBrokerModule,
    AuthModule,
  ],
  controllers: [
    HealthController,
    VideoUploadController,
    VideoMetadataController,
    VideoThumbnailController,
    VideoDownloadController,
  ],
  providers: [
    VideoStateService,
    VideoMetadataService,
    ContentQueryService,
    VideoWorkerService,
    VideoCleanupService,
    VideoRepository,
    YoutubeService,
    VideoThumbnailService,
    ContentDownloadService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
