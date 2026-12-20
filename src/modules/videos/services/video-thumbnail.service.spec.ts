import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from 'vitest';
import {
  ConflictException,
  NotFoundException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  VideoThumbnailService,
  detectarFormatoMiniatura,
} from './video-thumbnail.service.js';
import type { MinioService } from '../../../infrastructure/minio/minio.service.js';
import type { VideoRepository } from '../repository/video.repository.js';
import type { VideoRow } from '../../../db/schema.js';

const BUCKET_THUMBNAILS = 'thumbnails';
const VIDEO_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = 'thumbnail-owner';

const JPG_BUFFER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);

function crearVideoRow(overrides: Partial<VideoRow> = {}): VideoRow {
  return {
    id: VIDEO_ID,
    status: 'borrador',
    scheduled_at: null,
    youtube_url: null,
    thumbnail_url: null,
    filename: 'video.mp4',
    object_key: `${VIDEO_ID}/video.mp4`,
    minio_upload_id: 'upload-1',
    size_bytes: 2048,
    checksum_sha256: null,
    checksum_declarado: null,
    owner_id: OWNER_ID,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('detectarFormatoMiniatura', () => {
  it('detecta JPG por magic bytes', () => {
    expect(detectarFormatoMiniatura(JPG_BUFFER)).toBe('jpg');
  });

  it('detecta PNG por magic bytes', () => {
    expect(detectarFormatoMiniatura(PNG_BUFFER)).toBe('png');
  });

  it('devuelve null para contenido inválido o demasiado corto', () => {
    expect(detectarFormatoMiniatura(Buffer.from('GIF89a'))).toBeNull();
    expect(detectarFormatoMiniatura(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(detectarFormatoMiniatura(Buffer.alloc(0))).toBeNull();
  });
});

describe('VideoThumbnailService', () => {
  let minioService: {
    subirObjeto: Mock<MinioService['subirObjeto']>;
    obtenerStorageUrl: Mock<MinioService['obtenerStorageUrl']>;
    eliminarObjeto: Mock<MinioService['eliminarObjeto']>;
  };
  let videoRepository: {
    buscarPorIdYPropietario: Mock<VideoRepository['buscarPorIdYPropietario']>;
    actualizarMiniatura: Mock<VideoRepository['actualizarMiniatura']>;
  };
  let service: VideoThumbnailService;

  beforeEach(() => {
    vi.stubEnv('MINIO_BUCKET_THUMBNAILS', BUCKET_THUMBNAILS);

    minioService = {
      subirObjeto: vi
        .fn<MinioService['subirObjeto']>()
        .mockResolvedValue(undefined),
      obtenerStorageUrl: vi
        .fn<MinioService['obtenerStorageUrl']>()
        .mockImplementation((bucket, key) => `s3://${bucket}/${key}`),
      eliminarObjeto: vi
        .fn<MinioService['eliminarObjeto']>()
        .mockResolvedValue(undefined),
    };

    videoRepository = {
      buscarPorIdYPropietario: vi
        .fn<VideoRepository['buscarPorIdYPropietario']>()
        .mockResolvedValue(crearVideoRow()),
      actualizarMiniatura: vi
        .fn<VideoRepository['actualizarMiniatura']>()
        .mockImplementation((id, _ownerId, thumbnailUrl) =>
          Promise.resolve(crearVideoRow({ id, thumbnail_url: thumbnailUrl })),
        ),
    };

    service = new VideoThumbnailService(
      minioService as unknown as MinioService,
      videoRepository as unknown as VideoRepository,
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('validación de magic bytes y MIME', () => {
    it('acepta JPG válido con mimetype image/jpeg', async () => {
      const resultado = await service.subirMiniatura(VIDEO_ID, OWNER_ID, {
        buffer: JPG_BUFFER,
        mimetype: 'image/jpeg',
      });

      expect(resultado).toEqual({
        contentId: VIDEO_ID,
        thumbnailUrl: `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.jpg`,
      });
      expect(minioService.subirObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.jpg`,
        JPG_BUFFER,
        'image/jpeg',
      );
    });

    it('acepta PNG válido con mimetype image/png', async () => {
      const resultado = await service.subirMiniatura(VIDEO_ID, OWNER_ID, {
        buffer: PNG_BUFFER,
        mimetype: 'image/png',
      });

      expect(resultado).toEqual({
        contentId: VIDEO_ID,
        thumbnailUrl: `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.png`,
      });
      expect(minioService.subirObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.png`,
        PNG_BUFFER,
        'image/png',
      );
    });

    it('rechaza con 415 si el contenido tiene magic bytes inválidos aunque el MIME sea image/jpeg', async () => {
      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: Buffer.from('contenido-no-imagen'),
          mimetype: 'image/jpeg',
        }),
      ).rejects.toThrow(UnsupportedMediaTypeException);

      expect(videoRepository.buscarPorIdYPropietario).not.toHaveBeenCalled();
      expect(minioService.subirObjeto).not.toHaveBeenCalled();
    });

    it('rechaza con 415 un MIME no permitido (ej. image/gif o discordante con los magic bytes)', async () => {
      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: Buffer.from('GIF89a...'),
          mimetype: 'image/gif',
        }),
      ).rejects.toThrow(UnsupportedMediaTypeException);

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: PNG_BUFFER,
          mimetype: 'image/jpeg',
        }),
      ).rejects.toThrow(UnsupportedMediaTypeException);

      expect(videoRepository.buscarPorIdYPropietario).not.toHaveBeenCalled();
      expect(minioService.subirObjeto).not.toHaveBeenCalled();
    });
  });

  describe('estado y existencia del video', () => {
    it('lanza NotFoundException (404) cuando el video no existe', async () => {
      videoRepository.buscarPorIdYPropietario.mockResolvedValueOnce(null);

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: JPG_BUFFER,
          mimetype: 'image/jpeg',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(minioService.subirObjeto).not.toHaveBeenCalled();
    });

    it('lanza ConflictException (409) cuando el video está en estado publicado', async () => {
      videoRepository.buscarPorIdYPropietario.mockResolvedValueOnce(
        crearVideoRow({ status: 'publicado' }),
      );

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: PNG_BUFFER,
          mimetype: 'image/png',
        }),
      ).rejects.toThrow(ConflictException);

      expect(minioService.subirObjeto).not.toHaveBeenCalled();
    });
  });

  describe('reemplazo de miniatura y rollback en Garage', () => {
    it('borra la miniatura anterior cuando cambia la clave (ej. de png a jpg)', async () => {
      videoRepository.buscarPorIdYPropietario.mockResolvedValueOnce(
        crearVideoRow({
          thumbnail_url: `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.png`,
        }),
      );

      const resultado = await service.subirMiniatura(VIDEO_ID, OWNER_ID, {
        buffer: JPG_BUFFER,
        mimetype: 'image/jpeg',
      });

      expect(resultado.thumbnailUrl).toBe(
        `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.jpg`,
      );
      expect(minioService.subirObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.jpg`,
        JPG_BUFFER,
        'image/jpeg',
      );
      expect(videoRepository.actualizarMiniatura).toHaveBeenCalledWith(
        VIDEO_ID,
        OWNER_ID,
        `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.jpg`,
      );
      expect(minioService.eliminarObjeto).toHaveBeenCalledTimes(1);
      expect(minioService.eliminarObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.png`,
      );
    });

    it('no intenta borrar objeto anterior si se sobrescribe la misma clave o si la URL no pertenece al bucket', async () => {
      videoRepository.buscarPorIdYPropietario.mockResolvedValueOnce(
        crearVideoRow({
          thumbnail_url: `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.jpg`,
        }),
      );

      await service.subirMiniatura(VIDEO_ID, OWNER_ID, {
        buffer: JPG_BUFFER,
        mimetype: 'image/jpeg',
      });

      expect(minioService.eliminarObjeto).not.toHaveBeenCalled();
    });

    it('no falla si eliminar la miniatura anterior en Garage arroja error', async () => {
      videoRepository.buscarPorIdYPropietario.mockResolvedValueOnce(
        crearVideoRow({
          thumbnail_url: `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.png`,
        }),
      );
      minioService.eliminarObjeto.mockRejectedValueOnce(
        new Error('S3 timeout'),
      );

      const resultado = await service.subirMiniatura(VIDEO_ID, OWNER_ID, {
        buffer: JPG_BUFFER,
        mimetype: 'image/jpeg',
      });

      expect(resultado.thumbnailUrl).toBe(
        `s3://${BUCKET_THUMBNAILS}/${VIDEO_ID}/thumbnail.jpg`,
      );
      expect(minioService.eliminarObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.png`,
      );
    });

    it('hace rollback borrando el objeto subido en Garage si falla la actualización en PostgreSQL', async () => {
      const dbError = new Error('connection refused');
      videoRepository.actualizarMiniatura.mockRejectedValueOnce(dbError);

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: PNG_BUFFER,
          mimetype: 'image/png',
        }),
      ).rejects.toThrow(dbError);

      expect(minioService.subirObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.png`,
        PNG_BUFFER,
        'image/png',
      );
      expect(minioService.eliminarObjeto).toHaveBeenCalledTimes(1);
      expect(minioService.eliminarObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.png`,
      );
    });

    it('hace rollback en Garage y lanza 404 si actualizarMiniatura devuelve null', async () => {
      videoRepository.actualizarMiniatura.mockResolvedValueOnce(null);

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: JPG_BUFFER,
          mimetype: 'image/jpeg',
        }),
      ).rejects.toThrow(NotFoundException);

      expect(minioService.eliminarObjeto).toHaveBeenCalledWith(
        BUCKET_THUMBNAILS,
        `${VIDEO_ID}/thumbnail.jpg`,
      );
    });

    it('lanza error si MINIO_BUCKET_THUMBNAILS no está definida', async () => {
      vi.stubEnv('MINIO_BUCKET_THUMBNAILS', '');

      await expect(
        service.subirMiniatura(VIDEO_ID, OWNER_ID, {
          buffer: JPG_BUFFER,
          mimetype: 'image/jpeg',
        }),
      ).rejects.toThrow('MINIO_BUCKET_THUMBNAILS no está definida');
    });
  });
});
