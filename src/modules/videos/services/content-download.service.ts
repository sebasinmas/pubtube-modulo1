import { Injectable } from '@nestjs/common';
import { extname } from 'node:path';
import { MinioService } from '../../../infrastructure/minio/minio.service.js';
import { VideoRepository } from '../repository/video.repository.js';
import { VideoMetadataService } from './video-metadata.service.js';
import { DownloadUrlResponseDto } from '../dto/download-url.dto.js';
import { contenidoNoEncontrado } from '../video.errors.js';

const URL_EXPIRY_SECONDS = 3600;

function contentTypeDesdeNombre(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case '.mp4':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    default:
      return 'application/octet-stream';
  }
}

@Injectable()
export class ContentDownloadService {
  private readonly bucketName = process.env.MINIO_BUCKET_CONTENT ?? 'videos';

  constructor(
    private readonly videoMetadataService: VideoMetadataService,
    private readonly videoRepository: VideoRepository,
    private readonly minioService: MinioService,
  ) {}

  async obtenerUrlDescarga(
    contentId: string,
    ownerId: string,
  ): Promise<DownloadUrlResponseDto> {
    // Reutiliza exactamente las reglas de acceso por propietario/visibilidad
    // implementadas por GET /metadata antes de emitir un enlace de descarga.
    await this.videoMetadataService.obtenerMetadatos(contentId, ownerId);

    const video = await this.videoRepository.buscarPorId(contentId);
    if (!video) throw contenidoNoEncontrado();

    const infoObjeto = await this.minioService.obtenerMetadatosObjeto(
      this.bucketName,
      video.object_key,
    );
    const contentType =
      infoObjeto.contentType &&
      infoObjeto.contentType !== 'application/octet-stream'
        ? infoObjeto.contentType
        : contentTypeDesdeNombre(video.filename);

    return {
      url: await this.minioService.obtenerUrlLecturaInterna(
        this.bucketName,
        video.object_key,
        contentType,
        URL_EXPIRY_SECONDS,
      ),
      expiresIn: URL_EXPIRY_SECONDS,
      contentType,
      sizeBytes: infoObjeto.sizeBytes,
    };
  }
}
