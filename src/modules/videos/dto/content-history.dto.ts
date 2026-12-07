import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { VideoStatus, VideoVisibility } from '../video.entity.js';

export interface MetadataVersionItemInit {
  id: string;
  version: number;
  title: string;
  description: string | null;
  tags: string[] | null;
  visibility: VideoVisibility;
  createdAt: Date;
}

export class MetadataVersionItemDto {
  @ApiProperty({
    format: 'uuid',
    description: 'ID único de la versión de metadatos',
  })
  id: string;

  @ApiProperty({
    example: 1,
    minimum: 1,
    description: 'Número de versión auto-incremental',
  })
  version: number;

  @ApiProperty({
    example: 'Introducción a NestJS',
    description: 'Título del video en esta versión',
  })
  title: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Descripción del video en esta versión',
  })
  description: string | null;

  @ApiPropertyOptional({
    type: [String],
    nullable: true,
    description: 'Etiquetas asociadas en esta versión',
  })
  tags: string[] | null;

  @ApiProperty({
    enum: VideoVisibility,
    description: 'Visibilidad del video en esta versión',
  })
  visibility: VideoVisibility;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Fecha de creación de esta versión',
  })
  createdAt: Date;

  constructor(init: MetadataVersionItemInit) {
    this.id = init.id;
    this.version = init.version;
    this.title = init.title;
    this.description = init.description;
    this.tags = init.tags;
    this.visibility = init.visibility;
    this.createdAt = init.createdAt;
  }
}

export interface ContentHistoryResponseInit {
  contentId: string;
  status: VideoStatus;
  currentMetadata?: MetadataVersionItemDto | null;
  history?: MetadataVersionItemDto[];
}

export class ContentHistoryResponseDto {
  @ApiProperty({
    format: 'uuid',
    description: 'ID único del contenido (video)',
  })
  contentId: string;

  @ApiProperty({
    enum: VideoStatus,
    description: 'Estado editorial presente del video',
  })
  status: VideoStatus;

  @ApiPropertyOptional({
    type: () => MetadataVersionItemDto,
    nullable: true,
    description:
      'Versión vigente de metadatos (null si el video aún no tiene metadatos)',
  })
  currentMetadata: MetadataVersionItemDto | null;

  @ApiProperty({
    type: [MetadataVersionItemDto],
    description:
      'Lista inmutable de versiones históricas ordenadas por versión descendente',
  })
  history: MetadataVersionItemDto[];

  constructor(init: ContentHistoryResponseInit) {
    this.contentId = init.contentId;
    this.status = init.status;
    this.currentMetadata = init.currentMetadata ?? null;
    this.history = init.history ?? [];
  }
}

export class ContentNotFoundErrorDto {
  @ApiProperty({ example: 404 })
  statusCode: number;

  @ApiProperty({ example: 'CONTENT_NOT_FOUND' })
  error: 'CONTENT_NOT_FOUND';

  @ApiProperty({ example: 'Contenido no encontrado' })
  message: string;

  constructor(init?: Partial<ContentNotFoundErrorDto>) {
    this.statusCode = init?.statusCode ?? 404;
    this.error = init?.error ?? 'CONTENT_NOT_FOUND';
    this.message = init?.message ?? 'Contenido no encontrado';
  }
}
