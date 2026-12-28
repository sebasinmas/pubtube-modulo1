import {
  Controller,
  Post,
  Body,
  BadRequestException,
  UnsupportedMediaTypeException,
  PayloadTooLargeException,
  HttpCode,
  Logger,
  Headers,
  Get,
  Param,
  Inject,
  ParseIntPipe,
  ParseUUIDPipe,
  ConflictException,
  GoneException,
  UnprocessableEntityException,
  Req,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
  ApiUnsupportedMediaTypeResponse,
} from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { Part } from '@aws-sdk/client-s3';
import { MinioService } from '../../../infrastructure/minio/minio.service.js';
import { MessageBrokerService } from '../../../infrastructure/messaging/message-broker.service.js';
import { VideoRepository } from '../repository/video.repository.js';
import type {
  RequestConIdentidadAutenticada,
  SessionValidator,
} from '../../../infrastructure/auth/session-validator.interface.js';
import type { VideoRow } from '../../../db/schema.js';
import {
  ChecksumDuplicadoError,
  contenidoNoEncontrado,
} from '../video.errors.js';
import {
  InitUploadDto,
  InitUploadResponseDto,
} from '../dto/init-upload.dto.js';
import {
  CompleteUploadDto,
  CompleteUploadResponseDto,
} from '../dto/complete-upload.dto.js';
import {
  DuplicateContentErrorDto,
  IntegrityCheckFailedErrorDto,
  SizeMismatchErrorDto,
  UploadSessionExpiredErrorDto,
} from '../dto/upload-errors.dto.js';

const MAX_UPLOAD_SIZE_BYTES = Number(
  process.env.MAX_UPLOAD_SIZE_BYTES ?? 2 * 1024 * 1024 * 1024, // 2GB por defecto
);

const SHA256_HEX = /^[0-9a-f]{64}$/i;

/*
  Normaliza el checksum declarado por el cliente (opcional en init).
  Devuelve null si no viene; lanza 400 si viene con formato inválido.
*/
function normalizarChecksumDeclarado(valor: unknown): string | null {
  if (valor === undefined || valor === null) return null;
  if (typeof valor !== 'string' || !SHA256_HEX.test(valor)) {
    throw new BadRequestException(
      'checksum debe ser un SHA-256 en hexadecimal (64 caracteres)',
    );
  }
  return valor.toLowerCase();
}

export const MENSAJE_DUPLICADO = 'Este video ya existe en el catálogo';

function contenidoDuplicado(existingContentId?: string): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'DUPLICATE_CONTENT',
    message: MENSAJE_DUPLICADO,
    ...(existingContentId ? { existingContentId } : {}),
  });
}

const CORRELATION_ID_HEADER = {
  name: 'x-correlation-id',
  required: false,
  description: 'ID de correlación opcional para trazabilidad distribuida',
} as const;

@ApiTags('content')
@Controller('api/content')
export class VideoUploadController {
  private readonly logger = new Logger(VideoUploadController.name);
  private readonly bucketName =
    process.env.MINIO_BUCKET_CONTENT ?? 'videos-upload';

  constructor(
    private readonly minioService: MinioService,
    private readonly videoRepository: VideoRepository,
    @Inject('MESSAGE_BROKER') private readonly broker: MessageBrokerService,
    @Inject('SESSION_VALIDATOR')
    private readonly sessionValidator: SessionValidator,
  ) {}

  @Post('init')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Iniciar sesión de carga resumible multipart (US-A1/US-A5)',
  })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiCreatedResponse({ type: InitUploadResponseDto })
  @ApiBadRequestResponse({
    description: 'Falta filename/sizeBytes o checksum con formato inválido',
  })
  @ApiConflictResponse({
    description: 'Ya existe contenido con el checksum declarado (US-A5)',
    type: DuplicateContentErrorDto,
  })
  @ApiUnsupportedMediaTypeResponse({ description: 'Solo mp4 y mov' })
  @ApiPayloadTooLargeResponse({ description: 'sizeBytes excede el máximo' })
  @ApiUnauthorizedResponse({
    description: 'La sesión no incluye una identidad autenticada verificable',
  })
  @ApiForbiddenResponse({
    description: 'M3 confirmó que el Bearer no corresponde a un usuario',
  })
  @ApiServiceUnavailableResponse({
    description: 'M3 no está disponible o devolvió una respuesta inválida',
  })
  async initUpload(
    @Body() payload: InitUploadDto,
    @Headers('x-correlation-id') correlationId: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{ status: number; uploadSessionId: string }> {
    const ownerId = await this.propietarioDe(request);

    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(`Iniciando subida [CorrelationID: ${finalCorrelationId}]`);

    const formatosValidos = ['video/mp4', 'video/quicktime'];

    if (!payload.mimeType || !formatosValidos.includes(payload.mimeType)) {
      throw new UnsupportedMediaTypeException(
        'Formato invalido. Solo se permite mp4 y mov',
      );
    }
    if (!payload.filename) {
      throw new BadRequestException('Falta el nombre del archivo (filename)');
    }
    if (
      payload.filename.includes('..') ||
      payload.filename.includes('/') ||
      payload.filename.includes('\\')
    ) {
      throw new BadRequestException(
        'Nombre de archivo inválido: no se permiten separadores de ruta ni secuencias ..',
      );
    }
    const sanitizedFilename = basename(payload.filename);
    if (!Number.isFinite(payload.sizeBytes) || payload.sizeBytes <= 0) {
      throw new BadRequestException(
        'Falta declarar el tamaño del archivo (sizeBytes), en bytes',
      );
    }
    if (payload.sizeBytes > MAX_UPLOAD_SIZE_BYTES) {
      throw new PayloadTooLargeException(
        `El archivo excede el tamaño máximo permitido (${MAX_UPLOAD_SIZE_BYTES} bytes)`,
      );
    }

    // US-A5: rechazo temprano, antes de reservar el multipart en el storage.
    const checksumDeclarado = normalizarChecksumDeclarado(payload.checksum);
    if (checksumDeclarado) {
      const existente =
        await this.videoRepository.buscarPorChecksum(checksumDeclarado);
      if (existente) {
        this.logger.warn(
          `Carga duplicada rechazada [CorrelationID: ${finalCorrelationId}]`,
        );
        throw contenidoDuplicado(
          existente.owner_id === ownerId ? existente.id : undefined,
        );
      }
    }

    const videoId = randomUUID();
    const objectKey = `${videoId}/${sanitizedFilename}`;
    const minioUploadId = await this.minioService.createMultipartUpload(
      objectKey,
      payload.mimeType,
    );

    try {
      await this.videoRepository.crearBorrador({
        id: videoId,
        filename: sanitizedFilename,
        object_key: objectKey,
        minio_upload_id: minioUploadId,
        size_bytes: payload.sizeBytes,
        owner_id: ownerId,
        checksum_declarado: checksumDeclarado,
      });
    } catch (error) {
      await this.minioService
        .abortarMultipartUpload(this.bucketName, objectKey, minioUploadId)
        .catch((err) => {
          this.logger.error('No se pudo abortar multipart huérfano', err);
        });
      throw error;
    }

    this.logger.log(
      `Borrador creado [VideoID: ${videoId}] [MinioUploadID: ${minioUploadId}]`,
    );
    return {
      status: 201,
      uploadSessionId: videoId,
    };
  }

  @Get(':sessionId/part/:partNumber')
  @ApiOperation({
    summary: 'Obtener URL prefirmada para subir una parte (US-A1)',
  })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiBadRequestResponse({
    description: 'sessionId inválido o partNumber fuera de rango [1, 10000]',
  })
  @ApiNotFoundResponse({
    description: 'Sesión de subida inexistente o no accesible',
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
  @ApiConflictResponse({
    description:
      'Otra carga del mismo archivo ya se completó: se aborta el multipart, ' +
      'se elimina la sesión y el cliente debe detener la subida.',
    type: DuplicateContentErrorDto,
  })
  async getPresignedUrl(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Param('partNumber', ParseIntPipe) partNumber: number,
    @Headers('x-correlation-id') correlationId?: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{ url: string }> {
    const ownerId = await this.propietarioDe(request);

    if (partNumber < 1 || partNumber > 10000) {
      throw new BadRequestException(
        'partNumber debe estar entre 1 y 10000 (especificación S3)',
      );
    }

    this.logger.log(
      `Generando URL prefirmada [SessionID: ${sessionId}] [Part: ${partNumber}] [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    const video = await this.buscarSesionPropietaria(sessionId, ownerId);
    await this.detenerSiYaExiste(video);

    const url = await this.minioService.getPresignedUrl(
      this.bucketName,
      video.object_key,
      video.minio_upload_id,
      partNumber,
    );

    return { url };
  }

  @Get('upload/:sessionId/status')
  @ApiOperation({ summary: 'Listar partes ya subidas de una sesión (US-A1)' })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiBadRequestResponse({
    description: 'El parámetro sessionId no tiene formato UUID válido',
  })
  @ApiNotFoundResponse({
    description: 'Sesión de subida inexistente o no accesible',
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
  @ApiConflictResponse({
    description:
      'Otra carga del mismo archivo ya se completó: se aborta el multipart, ' +
      'se elimina la sesión y el cliente debe detener la subida.',
    type: DuplicateContentErrorDto,
  })
  @ApiGoneResponse({
    description:
      'El multipart ya no existe en el storage (caducó); se elimina la sesión.',
    type: UploadSessionExpiredErrorDto,
  })
  async getUploadStatus(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Headers('x-correlation-id') correlationId: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{ status: number; parts: Part[] }> {
    const ownerId = await this.propietarioDe(request);
    this.logger.log(
      `Consultando progreso de sesion: ${sessionId} [CorrelationID: ${correlationId || 'N/A'}]`,
    );

    const video = await this.buscarSesionPropietaria(sessionId, ownerId);
    await this.detenerSiYaExiste(video);

    const parts = await this.conSesionVigente(video, () =>
      this.minioService.listParts(
        this.bucketName,
        video.object_key,
        video.minio_upload_id,
      ),
    );

    return {
      status: 200,
      parts,
    };
  }

  @Post('upload/:sessionId/complete')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Completar subida multipart, validar SHA-256 y emitir m1.video.uploaded (US-A1/US-A5)',
  })
  @ApiHeader(CORRELATION_ID_HEADER)
  @ApiOkResponse({ type: CompleteUploadResponseDto })
  @ApiBadRequestResponse({
    description: 'sessionId inválido o falta la lista de partes (parts)',
  })
  @ApiNotFoundResponse({
    description: 'Sesión de subida inexistente o no accesible',
  })
  @ApiConflictResponse({
    description:
      'Otro contenido con el mismo checksum se completó antes (carga concurrente). ' +
      'El multipart/objeto y la sesión duplicados se eliminan.',
    type: DuplicateContentErrorDto,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'El SHA-256 calculado no coincide con el checksum declarado. ' +
      'El objeto y la sesión se eliminan.',
    type: IntegrityCheckFailedErrorDto,
  })
  @ApiGoneResponse({
    description:
      'El multipart ya no existe en el storage (caducó); se elimina la sesión.',
    type: UploadSessionExpiredErrorDto,
  })
  @ApiUnprocessableEntityResponse({
    description:
      'El tamaño real del objeto no coincide con sizeBytes (error SIZE_MISMATCH).',
    type: SizeMismatchErrorDto,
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
  async completeUpload(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Body() payload: CompleteUploadDto,
    @Headers('x-correlation-id') correlationId: string,
    @Req() request?: RequestConIdentidadAutenticada,
  ): Promise<{
    status: number;
    contentId: string;
    checksumSha256: string;
  }> {
    const ownerId = await this.propietarioDe(request);
    const finalCorrelationId = correlationId || randomUUID();
    this.logger.log(
      `Iniciando ensamblaje de chunks [SessionID: ${sessionId}] [CorrelationID: ${finalCorrelationId}]`,
    );

    const video = await this.buscarSesionPropietaria(sessionId, ownerId);
    // Idempotencia: una sesión ya completada devuelve su resultado.
    if (video.checksum_sha256) {
      return {
        status: 200,
        contentId: video.id,
        checksumSha256: video.checksum_sha256,
      };
    }
    // Evita ensamblar y hashear un archivo que ya se sabe duplicado.
    await this.detenerSiYaExiste(video);

    if (
      !payload?.parts ||
      !Array.isArray(payload.parts) ||
      payload.parts.length === 0
    ) {
      throw new BadRequestException(
        'Falta la lista de partes (parts) o viene vacía',
      );
    }

    const partesFormateadas = payload.parts.map((p) => ({
      partNumber: p.PartNumber,
      etag: p.ETag,
    }));

    await this.conSesionVigente(video, () =>
      this.minioService.completeMultipartUpload(
        this.bucketName,
        video.object_key,
        video.minio_upload_id,
        partesFormateadas,
      ),
    );

    // Se valida el tamaño real antes de gastar tiempo en hashear.
    const tamanoReal = await this.minioService.obtenerTamanoObjeto(
      this.bucketName,
      video.object_key,
    );
    if (tamanoReal !== video.size_bytes) {
      await this.descartarCarga(video, 'ensamblada');
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'SIZE_MISMATCH',
        message: 'El tamaño del archivo recibido no coincide con sizeBytes',
        expected: video.size_bytes,
        actual: tamanoReal,
      });
    }

    // Hash del objeto completo leído por stream. No se usa el ETag: en
    // multipart no es el hash del archivo.
    const checksumSha256 = await this.minioService.calcularChecksumSha256(
      this.bucketName,
      video.object_key,
    );

    if (
      video.checksum_declarado &&
      checksumSha256 !== video.checksum_declarado
    ) {
      this.logger.warn(
        `Integridad fallida [SessionID: ${sessionId}] [CorrelationID: ${finalCorrelationId}]`,
      );
      await this.descartarCarga(video, 'ensamblada');
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'INTEGRITY_CHECK_FAILED',
        message:
          'El SHA-256 del archivo recibido no coincide con el checksum declarado',
        expected: video.checksum_declarado,
        actual: checksumSha256,
      });
    }

    let videoActualizado: VideoRow | null;
    try {
      // El evento se registra en la misma transacción que el checksum: un
      // reintento del cliente (que ya no publica) no puede perderlo.
      videoActualizado = await this.videoRepository.marcarComoSubido(
        sessionId,
        ownerId,
        checksumSha256,
        async (fila, tx) => {
          await this.broker.publish(
            'm1.video.uploaded',
            {
              contentId: fila.id,
              ownerId,
              checksum: checksumSha256,
              storageUrl: this.minioService.obtenerStorageUrl(
                this.bucketName,
                fila.object_key,
              ),
              sizeBytes: fila.size_bytes,
              uploadedAt: new Date().toISOString(),
            },
            { correlationId: finalCorrelationId, tx, eventVersion: 2 },
          );
        },
      );
    } catch (error) {
      if (!(error instanceof ChecksumDuplicadoError)) throw error;
      // Carrera: otra carga del mismo archivo se completó primero y el
      // índice único rechazó esta.
      this.logger.warn(
        `Carga duplicada al completar [SessionID: ${sessionId}] [CorrelationID: ${finalCorrelationId}]`,
      );
      await this.descartarCarga(video, 'ensamblada');
      throw contenidoDuplicado(
        error.existingOwnerId === ownerId ? error.existingContentId : undefined,
      );
    }
    if (!videoActualizado) {
      throw contenidoNoEncontrado();
    }

    this.logger.log(`Ensamblaje exitoso. [ContentID: ${videoActualizado.id}]`);

    return {
      status: 200,
      contentId: videoActualizado.id,
      checksumSha256,
    };
  }

  /*
    US-A5: si mientras esta sesión subía partes otra carga del mismo archivo
    (mismo checksum declarado) ya se completó, se corta la subida con 409 en
    la siguiente petición del cliente en vez de dejarle subir el archivo
    entero: se aborta el multipart (Garage libera las partes) y se elimina la
    sesión, así el cliente no tiene nada que reanudar.
  */
  private async detenerSiYaExiste(video: VideoRow): Promise<void> {
    if (!video.checksum_declarado) return;

    const existente = await this.videoRepository.buscarPorChecksum(
      video.checksum_declarado,
    );
    if (!existente || existente.id === video.id) return;

    this.logger.warn(
      `Subida en curso detenida por duplicado [SessionID: ${video.id}]`,
    );
    await this.descartarCarga(video, 'en-curso');
    throw contenidoDuplicado(
      existente.owner_id === video.owner_id ? existente.id : undefined,
    );
  }

  private async propietarioDe(
    request?: RequestConIdentidadAutenticada,
  ): Promise<string> {
    await this.sessionValidator.validar(request);
    const { sub } = await this.sessionValidator.obtenerIdentidad(request);
    return sub;
  }

  private async buscarSesionPropietaria(
    sessionId: string,
    ownerId: string,
  ): Promise<VideoRow> {
    const video = await this.videoRepository.buscarPorIdYPropietario(
      sessionId,
      ownerId,
    );
    if (!video || video.owner_id !== ownerId) throw contenidoNoEncontrado();
    return video;
  }

  /*
    Si el multipart ya no existe en el storage (Garage lo abortó por el
    lifecycle), la sesión no se puede reanudar: se elimina la fila huérfana y
    se responde 410 en vez de un 500.
  */
  private async conSesionVigente<T>(
    video: VideoRow,
    operacion: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operacion();
    } catch (error) {
      if ((error as { name?: string }).name !== 'NoSuchUpload') throw error;
      this.logger.warn(
        `Sesión caducada en el storage [SessionID: ${video.id}]`,
      );
      try {
        await this.videoRepository.eliminar(video.id);
      } catch (errorBd) {
        this.logger.error(`No se pudo eliminar la sesión ${video.id}`, errorBd);
      }
      throw new GoneException({
        statusCode: 410,
        error: 'UPLOAD_SESSION_EXPIRED',
        message: 'La sesión de subida caducó; inicia una nueva',
      });
    }
  }

  /*
    Libera en Garage lo que haya dejado una carga rechazada (multipart abierto
    o objeto ya ensamblado) y elimina la sesión (fila en borrador), para no
    dejar huérfanos. Un fallo aquí se loguea pero no oculta el error original.
  */
  private async descartarCarga(
    video: VideoRow,
    etapa: 'en-curso' | 'ensamblada',
  ): Promise<void> {
    try {
      if (etapa === 'en-curso') {
        await this.minioService.abortarMultipartUpload(
          this.bucketName,
          video.object_key,
          video.minio_upload_id,
        );
      } else {
        await this.minioService.eliminarObjeto(
          this.bucketName,
          video.object_key,
        );
      }
    } catch (error) {
      this.logger.error(
        `No se pudo liberar el almacenamiento de ${video.object_key}`,
        error,
      );
    }
    try {
      await this.videoRepository.eliminar(video.id);
    } catch (error) {
      this.logger.error(`No se pudo eliminar la sesión ${video.id}`, error);
    }
  }
}
