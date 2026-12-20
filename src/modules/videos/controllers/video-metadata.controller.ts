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
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import type {
  RequestConIdentidadAutenticada,
  SessionValidator,
} from '../../../infrastructure/auth/session-validator.interface.js';
import type { VideoRow } from '../../../db/schema.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';
import {
  GetContentQueryDto,
  GetContentResponseDto,
} from '../dto/get-content.dto.js';
import {
  ContentHistoryResponseDto,
  ContentNotFoundErrorDto,
} from '../dto/content-history.dto.js';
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
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async consultarCatalogo(
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    query: GetContentQueryDto,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<GetContentResponseDto<VideoRow>> {
    const ownerId = await this.propietarioDe(request);
    this.logger.log(
      `Consultando catálogo [Status: ${query.status ?? 'todos'}] [Page: ${query.page ?? 1}] [Size: ${query.size ?? 10}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.contentQueryService.obtenerContenidos(query, ownerId);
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
  @ApiNotFoundResponse({ description: 'El video no existe o no es accesible' })
  @ApiConflictResponse({
    description: 'Transición de estado inválida para el estado actual',
  })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async marcarComoListo(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Body() dto: UpdateMetadataDto,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{ contentId: string; status: 'listo' }> {
    const ownerId = await this.propietarioDe(request);

    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(
      `Marcando como listo [ContentID: ${contentId}] [CorrelationID: ${finalCorrelationId}]`,
    );

    return this.videoStateService.marcarComoListo(
      contentId,
      ownerId,
      dto,
      finalCorrelationId,
    );
  }

  /** PUT que genera una nueva versión de metadatos y emite m1.metadata.updated. */
  @Put(':contentId/metadata')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Crear una nueva versión de metadatos del video (US-A2)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Nueva versión de metadatos creada' })
  @ApiBadRequestResponse({ description: 'Metadatos inválidos' })
  @ApiNotFoundResponse({ description: 'El video no existe o no es accesible' })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async actualizarMetadata(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Body() dto: UpdateMetadataDto,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    const ownerId = await this.propietarioDe(request);

    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(
      `Actualizando metadatos [ContentID: ${contentId}] [CorrelationID: ${finalCorrelationId}]`,
    );

    return this.videoMetadataService.actualizarMetadatos(
      contentId,
      ownerId,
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
  @ApiBadRequestResponse({
    description: 'El parámetro contentId no tiene formato UUID válido',
  })
  @ApiNotFoundResponse({
    description: 'El video privado no existe o no es accesible',
  })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async obtenerMetadata(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
  }> {
    const ownerId = await this.propietarioDe(request);
    this.logger.log(
      `Consultando metadatos [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerMetadatos(contentId, ownerId);
  }

  /**
   * Devuelve el estado editorial actual del video junto con el historial
   * inmutable de sus versiones de metadatos ordenadas descendentemente (US-A2.5).
   */
  @Get(':contentId/history')
  @ApiOperation({
    summary:
      'Obtener estado actual del video e historial inmutable de metadatos (US-A2.5)',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({
    description: 'Estado actual del video e historial de metadatos ordenado',
    type: ContentHistoryResponseDto,
  })
  @ApiBadRequestResponse({
    description: 'El parámetro contentId no tiene formato UUID válido',
  })
  @ApiNotFoundResponse({
    description: 'El contenido privado no existe o no es accesible',
    type: ContentNotFoundErrorDto,
  })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async obtenerHistorial(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<ContentHistoryResponseDto> {
    const ownerId = await this.propietarioDe(request);

    this.logger.log(
      `Consultando historial y estado actual [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerHistorialConEstado(
      contentId,
      ownerId,
    );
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
  @ApiBadRequestResponse({
    description: 'El parámetro contentId no tiene formato UUID válido',
  })
  @ApiNotFoundResponse({ description: 'El video no existe o no es accesible' })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async obtenerMetadatosConHistorial(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata | null;
    historial: VideoMetadata[];
  }> {
    const ownerId = await this.propietarioDe(request);
    this.logger.log(
      `Consultando metadatos e historial [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerMetadatosConHistorial(
      contentId,
      ownerId,
    );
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
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ description: 'Versión puntual de metadatos' })
  @ApiBadRequestResponse({
    description: 'contentId o número de versión inválido',
  })
  @ApiNotFoundResponse({
    description: 'El video o la versión no existe o no es accesible',
  })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async obtenerVersion(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Param('version', ParseIntPipe) version: number,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{
    status: number;
    contentId: string;
    metadata: VideoMetadata;
  }> {
    const ownerId = await this.propietarioDe(request);
    this.logger.log(
      `Consultando versión ${version} de metadatos [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.videoMetadataService.obtenerVersion(
      contentId,
      ownerId,
      version,
    );
  }

  private async propietarioDe(
    request?: RequestConIdentidadAutenticada,
  ): Promise<string> {
    await this.sessionValidator.validar(request);
    const { sub } = await this.sessionValidator.obtenerIdentidad(request);
    return sub;
  }
}
