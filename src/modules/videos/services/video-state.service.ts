import {
  Injectable,
  BadRequestException,
  ConflictException,
  Inject,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { metadataVersions, videos } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import { MessageBrokerService } from '../../../infrastructure/messaging/message-broker.service.js';
import { contenidoNoEncontrado } from '../video.errors.js';

export interface MetadataPayload {
  title: string;
  visibility: string;
  description?: string;
  tags?: string[];
}

const VISIBILIDADES_VALIDAS = ['public', 'private', 'unlisted'];

@Injectable()
export class VideoStateService {
  constructor(
    @Inject('DATABASE_CONNECTION') private readonly db: DrizzleDb,
    @Inject('MESSAGE_BROKER') private readonly broker: MessageBrokerService,
  ) {}

  async marcarComoListo(
    contentId: string,
    ownerId: string,
    metadata: MetadataPayload,
    correlationId?: string,
  ): Promise<{ contentId: string; status: 'listo' }> {
    if (!metadata || !metadata.title || !metadata.visibility) {
      throw new BadRequestException(
        'Metadata incompleta para pasar a estado listo',
      );
    }

    if (!VISIBILIDADES_VALIDAS.includes(metadata.visibility)) {
      throw new BadRequestException(
        `Visibilidad inválida: debe ser una de ${VISIBILIDADES_VALIDAS.join(', ')}`,
      );
    }

    await this.db.transaction(async (tx) => {
      const [video] = await tx
        .select()
        .from(videos)
        .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)))
        .for('update')
        .limit(1);

      if (!video || video.owner_id !== ownerId) throw contenidoNoEncontrado();
      if (video.status !== 'borrador') {
        throw new ConflictException(
          'Solo se puede marcar como listo un video en borrador',
        );
      }

      await tx
        .update(videos)
        .set({ status: 'listo' })
        .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)));

      await tx.insert(metadataVersions).values({
        videoId: contentId,
        version: 1,
        title: metadata.title,
        description: metadata.description ?? null,
        tags: metadata.tags ?? null,
        visibility: metadata.visibility as 'public' | 'private' | 'unlisted',
      });

      // Mismo commit: el evento existe si y solo si el cambio se persistió.
      await this.broker.publish(
        'm1.metadata.updated',
        {
          contentId,
          ownerId,
          version: 1,
          title: metadata.title,
          tags: metadata.tags || [],
          visibility: metadata.visibility,
          status: 'listo',
          ...(metadata.description !== undefined
            ? { description: metadata.description }
            : {}),
        },
        { correlationId, tx, eventVersion: 2 },
      );
    });

    return {
      contentId,
      status: 'listo',
    };
  }

  async marcarComoProgramado(
    contentId: string,
    ownerId: string,
    scheduledAt: Date,
  ): Promise<void> {
    if (!(scheduledAt instanceof Date) || isNaN(scheduledAt.getTime())) {
      throw new BadRequestException('Fecha de programación inválida');
    }

    if (scheduledAt < new Date()) {
      throw new BadRequestException('La fecha de programación debe ser futura');
    }

    await this.db.transaction(async (tx) => {
      const [video] = await tx
        .select()
        .from(videos)
        .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)))
        .for('update')
        .limit(1);

      if (!video || video.owner_id !== ownerId) throw contenidoNoEncontrado();
      if (video.status !== 'listo') {
        throw new BadRequestException(
          'Solo se puede programar un video que esté en estado "listo"',
        );
      }

      await tx
        .update(videos)
        .set({ status: 'programado', scheduled_at: scheduledAt })
        .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)));
    });
  }
}
