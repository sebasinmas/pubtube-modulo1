import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import type {
  RequestConIdentidadAutenticada,
  SessionValidator,
} from '../../../infrastructure/auth/session-validator.interface.js';
import { VideoThumbnailService } from '../services/video-thumbnail.service.js';
import { UploadThumbnailResponseDto } from '../dto/upload-thumbnail.dto.js';

const MAX_THUMBNAIL_SIZE_BYTES = Number(
  process.env.MAX_THUMBNAIL_SIZE_BYTES ?? 2 * 1024 * 1024, // 2MB por defecto
);

@ApiTags('content')
@Controller('api/content')
export class VideoThumbnailController {
  private readonly logger = new Logger(VideoThumbnailController.name);

  constructor(
    private readonly thumbnailService: VideoThumbnailService,
    @Inject('SESSION_VALIDATOR')
    private readonly sessionValidator: SessionValidator,
  ) {}

  /*
    El límite de tamaño lo aplica multer mientras lee el cuerpo: al excederlo
    Nest responde 413 sin guardar el archivo completo en memoria.
  */
  @Post(':id/thumbnail')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Subir o reemplazar la miniatura del video (US-A3)',
  })
  @ApiHeader({
    name: 'x-correlation-id',
    required: false,
    description: 'ID de correlación opcional para trazabilidad distribuida',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_THUMBNAIL_SIZE_BYTES, files: 1 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Imagen jpg o png',
        },
      },
    },
  })
  @ApiOkResponse({ type: UploadThumbnailResponseDto })
  @ApiBadRequestResponse({
    description: 'Falta el archivo (campo "file") o el id no es un UUID',
  })
  @ApiNotFoundResponse({ description: 'El video no existe' })
  @ApiUnauthorizedResponse({
    description: 'La sesión no tiene identidad válida',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  @ApiConflictResponse({
    description: 'El video ya está publicado: su miniatura no se puede cambiar',
  })
  @ApiUnsupportedMediaTypeResponse({ description: 'Solo jpg y png' })
  @ApiPayloadTooLargeResponse({
    description: 'La imagen excede MAX_THUMBNAIL_SIZE_BYTES',
  })
  async subirMiniatura(
    @Param('id', new ParseUUIDPipe()) id: string,
    @UploadedFile() archivo: Express.Multer.File | undefined,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<UploadThumbnailResponseDto> {
    await this.sessionValidator.validar(request);
    const { sub: ownerId } =
      await this.sessionValidator.obtenerIdentidad(request);

    this.logger.log(
      `Subiendo miniatura [ContentID: ${id}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    if (!archivo) {
      throw new BadRequestException(
        'Falta el archivo de la miniatura (campo "file", multipart/form-data)',
      );
    }

    return this.thumbnailService.subirMiniatura(id, ownerId, archivo);
  }
}
