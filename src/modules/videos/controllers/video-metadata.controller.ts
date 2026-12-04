import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import type { SessionValidator } from '../../../infrastructure/auth/session-validator.interface.js';
import type { VideoRow } from '../../../db/schema.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';
import {
  GetContentQueryDto,
  GetContentResponseDto,
} from '../dto/get-content.dto.js';
import { VideoMetadataService } from '../services/video-metadata.service.js';
import { VideoStateService } from '../services/video-state.service.js';
import { ContentQueryService } from '../services/content-query.service.js';
import { VideoMetadata } from '../video.entity.js';

const CORRELATION_ID_HEADER = {
  name: 'x-correlation-id',
  required: false,
  description: 'ID de correlación opcional para trazabilidad distribuida',
} as const;

/**
 * Endpoints de lectura y escritura de metadatos versionados (US-A2) y
 * consulta paginada de catálogo (US-A6).
 */
@ApiTags('content')
@Controller('api/content')
export class VideoMetadataController {
  private readonly logger = new Logger(VideoMetadataController.name);

  constructor(
    private readonly videoMetadataService: VideoMetadataService,
    @Inject('SESSION_VALIDATOR')
    private readonly sessionValidator: SessionValidator,
    private readonly videoStateService: VideoStateService,
    private readonly contentQueryService: ContentQueryService,
  ) {}

  /**
   * Consulta paginada y filtrada del catálogo de contenidos (US-A6).
   *
   * Los query params se validan con un pipe propio del endpoint (no depende del
   * pipe global de `main.ts`): `status`, `page` o `size` inválidos responden 400.
   */
  @Get()
  @ApiOperation({ summary: 'Consulta paginada del catálogo de contenidos' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ type: GetContentResponseDto })
  @ApiBadRequestResponse({
    description: 'status, page o size inválidos en los query params',
  })
  async consultarCatalogo(
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    query: GetContentQueryDto,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<GetContentResponseDto<VideoRow>> {
    this.logger.log(
      `Consultando catálogo [Status: ${query.status ?? 'todos'}] [Page: ${query.page ?? 1}] [Size: ${query.size ?? 10}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.contentQueryService.obtenerContenidos(query);
  }

  /** Transiciona un video en borrador a listo y persiste metadata inicial. */
  @Post(':contentId/listo')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Marcar video como listo con sus metadatos iniciales (US-A4)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Video marcado en estado listo' })
  @ApiBadRequestResponse({ description: 'Metadatos inválidos' })
  @ApiNotFoundResponse({ description: 'El video no existe' })
  @ApiConflictResponse({
    description: 'Transición de estado inválida para el estado actual',
  })
  async marcarComoListo(
    @Param('contentId') contentId: string,
    @Body() dto: UpdateMetadataDto,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<{ contentId: string; status: 'listo' }> {
    await this.sessionValidator.validar();

    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(
      `Marcando como listo [ContentID: ${contentId}] [CorrelationID: ${finalCorrelationId}]`,
    );

    return this.videoStateService.marcarComoListo(
      contentId,
      dto,
      finalCorrelationId,
    );
  }

  /** PUT que genera una nueva versión de metadatos y emite metadata.updated. */
  @Put(':contentId/metadata')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Crear una nueva versión de metadatos del video (US-A2)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Nueva versión de metadatos creada' })
  @ApiBadRequestResponse({ description: 'Metadatos inválidos' })
  @ApiNotFoundResponse({ description: 'El video no existe' })
  async actualizarMetadata(
    @Param('contentId') contentId: string,
    @Body() dto: UpdateMetadataDto,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    await this.sessionValidator.validar();

    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(
      `Actualizando metadatos [ContentID: ${contentId}] [CorrelationID: ${finalCorrelationId}]`,
    );

    return this.videoMetadataService.actualizarMetadatos(
      contentId,
      dto,
      finalCorrelationId,
    );
  }

  /** Lee la última versión de metadatos del video. */
  @Get(':contentId/metadata')
  @ApiOperation({ summary: 'Obtener la versión vigente de metadatos (US-A2)' })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Última versión de metadatos' })
  @ApiNotFoundResponse({ description: 'El video no existe' })
  async obtenerMetadata(
    @Param('contentId') contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
  }> {
    this.logger.log(
      `Consultando metadatos [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerMetadatos(contentId);
  }

  /**
   * Devuelve la versión vigente de metadatos junto con el historial completo
   * de versiones del video (de la más reciente a la más antigua).
   */
  @Get(':contentId')
  @ApiOperation({
    summary: 'Obtener metadatos vigentes e historial de versiones (US-A2)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Metadatos vigentes e historial completo' })
  @ApiNotFoundResponse({ description: 'El video no existe' })
  async obtenerMetadatosConHistorial(
    @Param('contentId') contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
    historial: VideoMetadata[];
  }> {
    this.logger.log(
      `Consultando metadatos e historial [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerMetadatosConHistorial(contentId);
  }

  /** Lee una versión puntual de metadatos del video. */
  @Get(':contentId/metadata/versions/:version')
  @ApiOperation({
    summary: 'Obtener una versión puntual de metadatos (US-A2)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiParam({
    name: 'version',
    type: Number,
    description: 'Número de versión (>= 1)',
  })
  @ApiOkResponse({ description: 'Versión puntual de metadatos' })
  @ApiBadRequestResponse({ description: 'Número de versión inválido' })
  @ApiNotFoundResponse({ description: 'El video o la versión no existe' })
  async obtenerVersion(
    @Param('contentId') contentId: string,
    @Param('version', ParseIntPipe) version: number,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    return this.videoMetadataService.obtenerVersion(contentId, version);
  }
}
