import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, count, desc, eq, getTableColumns, or } from 'drizzle-orm';
import { metadataVersions, videos } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import { MinioService } from '../../../infrastructure/minio/minio.service.js';
import {
  GetContentQueryDto,
  GetContentResponseDto,
} from '../dto/get-content.dto.js';
import type { VideoRow } from '../../../db/schema.js';

@Injectable()
export class ContentQueryService {
  constructor(
    @Inject('DATABASE_CONNECTION') private readonly db: DrizzleDb,
    @Optional() private readonly minioService?: MinioService,
  ) {}

  async obtenerContenidos(
    query: GetContentQueryDto,
    ownerId: string,
  ): Promise<GetContentResponseDto<VideoRow>> {
    const page = query.page ?? 1;
    const size = query.size ?? 10;
    const offset = (page - 1) * size;

    const metadataActual = this.db
      .selectDistinctOn([metadataVersions.videoId], {
        videoId: metadataVersions.videoId,
        visibility: metadataVersions.visibility,
      })
      .from(metadataVersions)
      .orderBy(metadataVersions.videoId, desc(metadataVersions.version))
      .as('metadata_actual');
    const condition = and(
      query.status ? eq(videos.status, query.status) : undefined,
      or(eq(videos.owner_id, ownerId), eq(metadataActual.visibility, 'public')),
    );

    const [items, totalResult] = await Promise.all([
      this.db
        .select({ ...getTableColumns(videos) })
        .from(videos)
        .leftJoin(metadataActual, eq(metadataActual.videoId, videos.id))
        .where(condition)
        .orderBy(desc(videos.created_at), desc(videos.id))
        .limit(size)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(videos)
        .leftJoin(metadataActual, eq(metadataActual.videoId, videos.id))
        .where(condition),
    ]);

    const resolvedItems = await Promise.all(
      items.map(async (item) => {
        if (
          this.minioService &&
          item.thumbnail_url &&
          item.thumbnail_url.startsWith('s3://')
        ) {
          const withoutScheme = item.thumbnail_url.slice(5);
          const slashIdx = withoutScheme.indexOf('/');
          if (slashIdx > 0) {
            const bucket = withoutScheme.slice(0, slashIdx);
            const key = withoutScheme.slice(slashIdx + 1);
            try {
              const signedUrl = await this.minioService.obtenerUrlLectura(
                bucket,
                key,
                3600,
              );
              return { ...item, thumbnail_url: signedUrl };
            } catch {
              return item;
            }
          }
        }
        return item;
      }),
    );

    const total = Number(totalResult[0]?.count ?? 0);
    const totalPages = total > 0 ? Math.ceil(total / size) : 0;

    return new GetContentResponseDto({
      items: resolvedItems,
      totalItems: total,
      totalPages,
      currentPage: page,
    });
  }
}
