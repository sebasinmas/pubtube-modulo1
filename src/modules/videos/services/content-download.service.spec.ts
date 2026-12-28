import { describe, expect, it, vi } from 'vitest';
import type { VideoRow } from '../../../db/schema.js';
import type { MinioService } from '../../../infrastructure/minio/minio.service.js';
import type { VideoRepository } from '../repository/video.repository.js';
import type { VideoMetadataService } from './video-metadata.service.js';
import { ContentDownloadService } from './content-download.service.js';

const CONTENT_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';

function crearVideo(overrides: Partial<VideoRow> = {}): VideoRow {
  return {
    id: CONTENT_ID,
    status: 'listo',
    scheduled_at: null,
    youtube_url: null,
    thumbnail_url: null,
    filename: 'clase.mp4',
    object_key: `${CONTENT_ID}/clase.mp4`,
    minio_upload_id: 'multipart-1',
    size_bytes: 2048,
    checksum_sha256: null,
    checksum_declarado: null,
    owner_id: OWNER_ID,
    created_at: new Date(0),
    ...overrides,
  };
}

describe('ContentDownloadService', () => {
  it('emite URL interna de una hora con el tamaño y tipo reportados por Garage', async () => {
    const videoMetadataService = {
      obtenerMetadatos: vi.fn<VideoMetadataService['obtenerMetadatos']>(),
    };
    const videoRepository = {
      buscarPorId: vi
        .fn<VideoRepository['buscarPorId']>()
        .mockResolvedValue(crearVideo()),
    };
    const minioService = {
      obtenerMetadatosObjeto: vi
        .fn<MinioService['obtenerMetadatosObjeto']>()
        .mockResolvedValue({ sizeBytes: 2048, contentType: 'video/mp4' }),
      obtenerUrlLecturaInterna: vi
        .fn<MinioService['obtenerUrlLecturaInterna']>()
        .mockResolvedValue('http://garage:3900/videos/signed'),
    };
    const service = new ContentDownloadService(
      videoMetadataService as unknown as VideoMetadataService,
      videoRepository as unknown as VideoRepository,
      minioService as unknown as MinioService,
    );

    await expect(
      service.obtenerUrlDescarga(CONTENT_ID, OWNER_ID),
    ).resolves.toEqual({
      url: 'http://garage:3900/videos/signed',
      expiresIn: 3600,
      contentType: 'video/mp4',
      sizeBytes: 2048,
    });
    expect(videoMetadataService.obtenerMetadatos).toHaveBeenCalledWith(
      CONTENT_ID,
      OWNER_ID,
    );
    expect(minioService.obtenerUrlLecturaInterna).toHaveBeenCalledWith(
      'videos',
      `${CONTENT_ID}/clase.mp4`,
      'video/mp4',
      3600,
    );
  });

  it('infiere video/quicktime para archivos anteriores sin Content-Type en Garage', async () => {
    const videoMetadataService = {
      obtenerMetadatos: vi.fn<VideoMetadataService['obtenerMetadatos']>(),
    };
    const videoRepository = {
      buscarPorId: vi
        .fn<VideoRepository['buscarPorId']>()
        .mockResolvedValue(crearVideo({ filename: 'grabacion.MOV' })),
    };
    const minioService = {
      obtenerMetadatosObjeto: vi
        .fn<MinioService['obtenerMetadatosObjeto']>()
        .mockResolvedValue({
          sizeBytes: 1024,
          contentType: 'application/octet-stream',
        }),
      obtenerUrlLecturaInterna: vi
        .fn<MinioService['obtenerUrlLecturaInterna']>()
        .mockResolvedValue('http://garage:3900/signed'),
    };
    const service = new ContentDownloadService(
      videoMetadataService as unknown as VideoMetadataService,
      videoRepository as unknown as VideoRepository,
      minioService as unknown as MinioService,
    );

    const result = await service.obtenerUrlDescarga(CONTENT_ID, OWNER_ID);

    expect(result.contentType).toBe('video/quicktime');
    expect(minioService.obtenerUrlLecturaInterna).toHaveBeenCalledWith(
      'videos',
      `${CONTENT_ID}/clase.mp4`,
      'video/quicktime',
      3600,
    );
  });

  it('no genera enlace cuando GET /metadata deniega el acceso', async () => {
    const videoMetadataService = {
      obtenerMetadatos: vi
        .fn<VideoMetadataService['obtenerMetadatos']>()
        .mockRejectedValue(new Error('acceso denegado')),
    };
    const videoRepository = {
      buscarPorId: vi.fn<VideoRepository['buscarPorId']>(),
    };
    const minioService = {
      obtenerMetadatosObjeto: vi.fn<MinioService['obtenerMetadatosObjeto']>(),
      obtenerUrlLecturaInterna:
        vi.fn<MinioService['obtenerUrlLecturaInterna']>(),
    };
    const service = new ContentDownloadService(
      videoMetadataService as unknown as VideoMetadataService,
      videoRepository as unknown as VideoRepository,
      minioService as unknown as MinioService,
    );

    await expect(
      service.obtenerUrlDescarga(CONTENT_ID, OWNER_ID),
    ).rejects.toThrow('acceso denegado');
    expect(videoRepository.buscarPorId).not.toHaveBeenCalled();
    expect(minioService.obtenerUrlLecturaInterna).not.toHaveBeenCalled();
  });
});
