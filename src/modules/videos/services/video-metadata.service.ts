import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq } from 'drizzle-orm';
import { metadataVersions, videos } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import { MessageBrokerService } from '../../../infrastructure/messaging/message-broker.service.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';
import {
  ContentHistoryResponseDto,
  MetadataVersionItemDto,
} from '../dto/content-history.dto.js';
import { contenidoNoEncontrado } from '../video.errors.js';
import {
  VideoMetadata,
  VideoStatus,
  VideoVisibility,
} from '../video.entity.js';

type FilaMetadata = typeof metadataVersions.$inferSelect;
type DatabaseVisibility = 'public' | 'private' | 'unlisted';

function normalizarTextoOpcional(
  valor: string | null | undefined,
): string | null {
  return valor?.trim() ? valor : null;
}

function mismaMetadata(
  actual: FilaMetadata,
  nueva: UpdateMetadataDto,
): boolean {
  const etiquetasActuales = actual.tags ?? [];
  const etiquetasNuevas = nueva.tags ?? [];
  const visibilidadNueva = nueva.visibility as DatabaseVisibility;

  return (
    actual.title.trim() === nueva.title.trim() &&
    normalizarTextoOpcional(actual.description) ===
      normalizarTextoOpcional(nueva.description) &&
    actual.visibility === visibilidadNueva &&
    etiquetasActuales.length === etiquetasNuevas.length &&
    etiquetasActuales.every(
      (etiqueta, indice) => etiqueta === etiquetasNuevas[indice],
    )
  );
}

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
    ownerId: string,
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
        .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)))
        .for('update')
        .limit(1);

      if (!video || video.owner_id !== ownerId) {
        throw contenidoNoEncontrado();
      }

      const [ultima] = await tx
        .select()
        .from(metadataVersions)
        .where(eq(metadataVersions.videoId, contentId))
        .orderBy(desc(metadataVersions.version))
        .limit(1);

      const cambiarEstado = video.status === 'borrador';
      if (cambiarEstado) {
        await tx
          .update(videos)
          .set({ status: 'listo' })
          .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)));
      }

      if (ultima && mismaMetadata(ultima, metadata)) {
        // Si el único cambio fue salir de borrador, se conserva el evento que
        // comunica esa transición sin duplicar la versión de metadatos.
        if (cambiarEstado) {
          await this.broker.publish(
            'm1.metadata.updated',
            {
              contentId,
              ownerId,
              version: ultima.version,
              title: ultima.title,
              tags: ultima.tags ?? [],
              visibility: ultima.visibility,
              status: 'listo',
              ...(ultima.description !== null
                ? { description: ultima.description }
                : {}),
            },
            { correlationId, tx, eventVersion: 2 },
          );
        }

        return ultima;
      }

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

      const estadoResultante = cambiarEstado ? 'listo' : video.status;

      // Mismo commit: el evento existe si y solo si el cambio se persistió.
      await this.broker.publish(
        'm1.metadata.updated',
        {
          contentId,
          ownerId,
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
  async obtenerMetadatos(
    contentId: string,
    ownerId: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
  }> {
    const [video] = await this.db
      .select({ id: videos.id, ownerId: videos.owner_id })
      .from(videos)
      .where(eq(videos.id, contentId))
      .limit(1);

    if (!video) throw contenidoNoEncontrado();

    const [fila] = await this.db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, contentId))
      .orderBy(desc(metadataVersions.version))
      .limit(1);

    if (
      video.ownerId !== ownerId &&
      (!fila ||
        (fila.visibility !== 'public' && fila.visibility !== 'unlisted'))
    ) {
      throw contenidoNoEncontrado();
    }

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
  async obtenerMetadatosConHistorial(
    contentId: string,
    ownerId: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
    historial: VideoMetadata[];
  }> {
    const filas = await this.db
      .select({ metadata: metadataVersions })
      .from(videos)
      .leftJoin(metadataVersions, eq(metadataVersions.videoId, videos.id))
      .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)))
      .orderBy(desc(metadataVersions.version));

    if (filas.length === 0) throw contenidoNoEncontrado();
    const versiones = filas.flatMap((fila) =>
      fila.metadata ? [fila.metadata] : [],
    );

    return {
      status: 200,
      contentId,
      metadata: versiones[0] ? this.aEntidad(versiones[0]) : null,
      historial: versiones.map((fila) => this.aEntidad(fila)),
    };
  }

  /**
   * Obtiene el estado editorial presente del video junto con la lista inmutable
   * de versiones históricas en `metadata_versions` (ordenadas por versión
   * descendente) mediante un LEFT JOIN (US-A2.5).
   */
  async obtenerHistorialConEstado(
    contentId: string,
    ownerId: string,
  ): Promise<ContentHistoryResponseDto> {
    const filas = await this.db
      .select({
        videoId: videos.id,
        videoStatus: videos.status,
        metadata: metadataVersions,
      })
      .from(videos)
      .leftJoin(metadataVersions, eq(metadataVersions.videoId, videos.id))
      .where(and(eq(videos.id, contentId), eq(videos.owner_id, ownerId)))
      .orderBy(desc(metadataVersions.version));

    if (filas.length === 0) {
      throw contenidoNoEncontrado();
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
    ownerId: string,
    version: number,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    const [fila] = await this.db
      .select({ metadata: metadataVersions })
      .from(metadataVersions)
      .innerJoin(videos, eq(videos.id, metadataVersions.videoId))
      .where(
        and(
          eq(metadataVersions.videoId, contentId),
          eq(metadataVersions.version, version),
          eq(videos.owner_id, ownerId),
        ),
      )
      .limit(1);

    if (!fila?.metadata) throw contenidoNoEncontrado();

    return {
      status: 200,
      contentId,
      metadata: this.aEntidad(fila.metadata),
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
