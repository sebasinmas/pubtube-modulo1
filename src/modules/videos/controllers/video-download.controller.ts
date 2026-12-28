import {
  Controller,
  Get,
  Headers,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
import type {
  RequestConIdentidadAutenticada,
  SessionValidator,
} from '../../../infrastructure/auth/session-validator.interface.js';
import { DownloadUrlResponseDto } from '../dto/download-url.dto.js';
import { ContentDownloadService } from '../services/content-download.service.js';

@ApiTags('content')
@Controller('api/content')
export class VideoDownloadController {
  private readonly logger = new Logger(VideoDownloadController.name);

  constructor(
    private readonly contentDownloadService: ContentDownloadService,
    @Inject('SESSION_VALIDATOR')
    private readonly sessionValidator: SessionValidator,
  ) {}

  @Get(':contentId/download-url')
  @ApiOperation({
    summary: 'Obtener URL interna prefirmada para descargar el video',
  })
  @ApiParam({ name: 'contentId', format: 'uuid', description: 'ID del video' })
  @ApiHeader({
    name: 'x-correlation-id',
    required: false,
    description: 'ID de correlación para trazabilidad distribuida',
  })
  @ApiOkResponse({ type: DownloadUrlResponseDto })
  @ApiBadRequestResponse({ description: 'El parámetro contentId no es UUID' })
  @ApiNotFoundResponse({
    description: 'El contenido no existe o no es accesible para esta sesión',
  })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no es usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async obtenerUrlDescarga(
    @Param('contentId', new ParseUUIDPipe()) contentId: string,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<DownloadUrlResponseDto> {
    await this.sessionValidator.validar(request);
    const { sub: ownerId } =
      await this.sessionValidator.obtenerIdentidad(request);
    this.logger.log(
      `Generando URL de descarga [ContentID: ${contentId}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    return this.contentDownloadService.obtenerUrlDescarga(contentId, ownerId);
  }
}
