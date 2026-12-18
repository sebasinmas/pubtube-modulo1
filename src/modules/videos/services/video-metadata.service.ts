import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { metadataVersions, videos } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import { MessageBrokerService } from '../../../infrastructure/messaging/message-broker.service.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';
import {
  ContentHistoryResponseDto,
  ContentNotFoundErrorDto,
  MetadataVersionItemDto,
} from '../dto/content-history.dto.js';
import { propietarioNoVerificado } from '../video.errors.js';
import {
  VideoMetadata,
  VideoStatus,
  VideoVisibility,
} from '../video.entity.js';

type FilaMetadata = typeof metadataVersions.$inferSelect;
type DatabaseVisibility = 'public' | 'private' | 'unlisted';

@Injectable()
export class VideoMetadataService {
  constructor(
    @Inject('DATABASE_CONNECTION') private readonly db: DrizzleDb,
    @Inject('MESSAGE_BROKER') private readonly broker: MessageBrokerService,
  ) {}

  /**
   * Persiste una nueva versión de metadatos (auto-incremental por video) y
   * registra el evento de dominio `m1.metadata.updated`.
   */
  async actualizarMetadatos(
    contentId: string,
    metadata: UpdateMetadataDto,
    correlationId?: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    const fila = await this.db.transaction(async (tx) => {
      const [video] = await tx
        .select()
        .from(videos)
        .where(eq(videos.id, contentId))
        .for('update')
        .limit(1);

      if (!video) {
        throw new NotFoundException('Video no encontrado');
      }
      if (!video.owner_id || video.owner_id.trim().length === 0) {
        throw propietarioNoVerificado();
      }

      if (video.status === 'borrador') {
        await tx
          .update(videos)
          .set({ status: 'listo' })
          .where(eq(videos.id, contentId));
      }

      const [ultima] = await tx
        .select({ version: metadataVersions.version })
        .from(metadataVersions)
        .where(eq(metadataVersions.videoId, contentId))
        .orderBy(desc(metadataVersions.version))
        .limit(1);

      const nuevaVersion = (ultima?.version ?? 0) + 1;

      const [fila] = await tx
        .insert(metadataVersions)
        .values({
          videoId: contentId,
          version: nuevaVersion,
          title: metadata.title,
          description: metadata.description ?? null,
          tags: metadata.tags ?? null,
          visibility: metadata.visibility as DatabaseVisibility,
        })
        .returning();

      const estadoResultante =
        video.status === 'borrador' ? 'listo' : video.status;

      // Mismo commit: el evento existe si y solo si el cambio se persistió.
      await this.broker.publish(
        'm1.metadata.updated',
        {
          contentId,
          ownerId: video.owner_id,
          version: fila.version,
          title: fila.title,
          tags: fila.tags ?? [],
          visibility: fila.visibility,
          ...(estadoResultante ? { status: estadoResultante } : {}),
          ...(fila.description !== null
            ? { description: fila.description }
            : {}),
        },
        { correlationId, tx, eventVersion: 2 },
      );

      return fila;
    });

    return {
      status: 200,
      contentId,
      metadata: this.aEntidad(fila),
    };
  }

  /** Lee la última versión de metadatos de un video (null si aún no tiene). */
  async obtenerMetadatos(contentId: string): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
  }> {
    const [video] = await this.db
      .select({ id: videos.id })
      .from(videos)
      .where(eq(videos.id, contentId))
      .limit(1);

    if (!video) {
      throw new NotFoundException('Video no encontrado');
    }

    const [fila] = await this.db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, contentId))
      .orderBy(desc(metadataVersions.version))
      .limit(1);

    return {
      status: 200,
      contentId,
      metadata: fila ? this.aEntidad(fila) : null,
    };
  }

  /**
   * Devuelve la versión vigente de metadatos junto con el historial completo
   * de versiones del video, de la más reciente a la más antigua.
   */
  async obtenerMetadatosConHistorial(contentId: string): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
    historial: VideoMetadata[];
  }> {
    const [video] = await this.db
      .select({ id: videos.id })
      .from(videos)
      .where(eq(videos.id, contentId))
      .limit(1);

    if (!video) {
      throw new NotFoundException('Video no encontrado');
    }

    const filas = await this.db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, contentId))
      .orderBy(desc(metadataVersions.version));

    return {
      status: 200,
      contentId,
      metadata: filas[0] ? this.aEntidad(filas[0]) : null,
      historial: filas.map((fila) => this.aEntidad(fila)),
    };
  }

  /**
   * Obtiene el estado editorial presente del video junto con la lista inmutable
   * de versiones históricas en `metadata_versions` (ordenadas por versión
   * descendente) mediante un LEFT JOIN (US-A2.5).
   */
  async obtenerHistorialConEstado(
    contentId: string,
  ): Promise<ContentHistoryResponseDto> {
    const filas = await this.db
      .select({
        videoId: videos.id,
        videoStatus: videos.status,
        metadata: metadataVersions,
      })
      .from(videos)
      .leftJoin(metadataVersions, eq(metadataVersions.videoId, videos.id))
      .where(eq(videos.id, contentId))
      .orderBy(desc(metadataVersions.version));

    if (filas.length === 0) {
      throw new NotFoundException(
        new ContentNotFoundErrorDto({
          statusCode: 404,
          error: 'CONTENT_NOT_FOUND',
          message: 'Contenido no encontrado',
        }),
      );
    }

    const history = filas
      .filter(
        (fila): fila is typeof fila & { metadata: FilaMetadata } =>
          fila.metadata !== null,
      )
      .map((fila) => new MetadataVersionItemDto(this.aEntidad(fila.metadata)));

    return new ContentHistoryResponseDto({
      contentId: filas[0].videoId,
      status: filas[0].videoStatus as VideoStatus,
      currentMetadata: history[0] ?? null,
      history,
    });
  }

  /** Lee una versión puntual de metadatos. */
  async obtenerVersion(
    contentId: string,
    version: number,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    const [fila] = await this.db
      .select()
      .from(metadataVersions)
      .where(
        and(
          eq(metadataVersions.videoId, contentId),
          eq(metadataVersions.version, version),
        ),
      )
      .limit(1);

    if (!fila) {
      throw new NotFoundException('Versión de metadatos no encontrada');
    }

    return {
      status: 200,
      contentId,
      metadata: this.aEntidad(fila),
    };
  }

  private aEntidad(fila: FilaMetadata): VideoMetadata {
    return {
      id: fila.id,
      version: fila.version,
      title: fila.title,
      description: fila.description,
      tags: fila.tags,
      visibility: fila.visibility as VideoVisibility,
      createdAt: fila.createdAt,
    };
  }
}
