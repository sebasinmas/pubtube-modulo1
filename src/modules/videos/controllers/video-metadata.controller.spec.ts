import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import type { VideoRow } from '../../../db/schema.js';
import type { SessionValidator } from '../../../infrastructure/auth/session-validator.interface.js';
import { VideoMetadataController } from './video-metadata.controller.js';
import {
  UpdateMetadataDto,
  VideoVisibility,
} from '../dto/update-metadata.dto.js';
import type { ContentQueryService } from '../services/content-query.service.js';
import type { VideoMetadataService } from '../services/video-metadata.service.js';
import type { VideoStateService } from '../services/video-state.service.js';
import { type VideoMetadata, VideoStatus } from '../video.entity.js';

const crearVideoRowFixture = (overrides: Partial<VideoRow> = {}): VideoRow => ({
  id: 'video-1',
  status: 'borrador',
  scheduled_at: null,
  youtube_url: null,
  thumbnail_url: null,
  filename: 'video.mp4',
  object_key: 'video-1/video.mp4',
  minio_upload_id: 'upload-1',
  size_bytes: 1024,
  checksum_sha256: null,
  checksum_declarado: null,
  owner_id: 'usuario-pruebas-01',
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

const crearMetadataFixture = (
  overrides: Partial<VideoMetadata> = {},
): VideoMetadata => ({
  id: 'mv-1',
  version: 2,
  title: 'Título de prueba',
  description: null,
  tags: null,
  visibility: VideoVisibility.PUBLIC,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides,
});

describe('VideoMetadataController', () => {
  let controller: VideoMetadataController;
  let mockMetadataService: {
    actualizarMetadatos: Mock<VideoMetadataService['actualizarMetadatos']>;
    obtenerMetadatos: Mock<VideoMetadataService['obtenerMetadatos']>;
    obtenerMetadatosConHistorial: Mock<
      VideoMetadataService['obtenerMetadatosConHistorial']
    >;
    obtenerHistorialConEstado: Mock<
      VideoMetadataService['obtenerHistorialConEstado']
    >;
    obtenerVersion: Mock<VideoMetadataService['obtenerVersion']>;
  };
  let mockSessionValidator: {
    validar: Mock<SessionValidator['validar']>;
    obtenerIdentidad: Mock<SessionValidator['obtenerIdentidad']>;
  };
  let mockContentQueryService: {
    obtenerContenidos: Mock<ContentQueryService['obtenerContenidos']>;
  };

  beforeEach(() => {
    const metadataV2 = crearMetadataFixture({ id: 'mv-1', version: 2 });
    const metadataV1 = crearMetadataFixture({ id: 'mv-1', version: 1 });

    mockMetadataService = {
      actualizarMetadatos: vi
        .fn<VideoMetadataService['actualizarMetadatos']>()
        .mockResolvedValue({
          status: 200,
          contentId: 'abc',
          metadata: metadataV2,
        }),
      obtenerMetadatos: vi
        .fn<VideoMetadataService['obtenerMetadatos']>()
        .mockResolvedValue({
          status: 200,
          contentId: 'abc',
          metadata: metadataV2,
        }),
      obtenerMetadatosConHistorial: vi
        .fn<VideoMetadataService['obtenerMetadatosConHistorial']>()
        .mockResolvedValue({
          status: 200,
          contentId: 'abc',
          metadata: metadataV2,
          historial: [metadataV2],
        }),
      obtenerHistorialConEstado: vi
        .fn<VideoMetadataService['obtenerHistorialConEstado']>()
        .mockResolvedValue({
          contentId: '11111111-1111-4111-8111-111111111111',
          status: VideoStatus.LISTO,
          currentMetadata: crearMetadataFixture({ id: 'mv-2', version: 2 }),
          history: [
            crearMetadataFixture({ id: 'mv-2', version: 2 }),
            metadataV1,
          ],
        }),
      obtenerVersion: vi
        .fn<VideoMetadataService['obtenerVersion']>()
        .mockResolvedValue({
          status: 200,
          contentId: 'abc',
          metadata: metadataV1,
        }),
    };

    mockSessionValidator = {
      validar: vi.fn<SessionValidator['validar']>().mockResolvedValue(true),
      obtenerIdentidad: vi
        .fn<SessionValidator['obtenerIdentidad']>()
        .mockResolvedValue({ sub: 'usuario-pruebas-01' }),
    };

    const mockStateService: {
      marcarComoListo: Mock<VideoStateService['marcarComoListo']>;
    } = {
      marcarComoListo: vi
        .fn<VideoStateService['marcarComoListo']>()
        .mockResolvedValue({
          contentId: 'abc',
          status: 'listo',
        }),
    };

    mockContentQueryService = {
      obtenerContenidos: vi
        .fn<ContentQueryService['obtenerContenidos']>()
        .mockResolvedValue({
          items: [crearVideoRowFixture()],
          totalItems: 1,
          totalPages: 1,
          currentPage: 1,
        }),
    };

    controller = new VideoMetadataController(
      mockMetadataService as unknown as VideoMetadataService,
      mockSessionValidator,
      mockStateService as unknown as VideoStateService,
      mockContentQueryService as unknown as ContentQueryService,
    );
  });

  describe('PUT /api/content/:contentId/metadata', () => {
    it('valida sesión, delega en el servicio y preserva el correlationId', async () => {
      const dto: UpdateMetadataDto = {
        title: 'Título nuevo',
        description: 'Descripción',
        tags: ['educación'],
        visibility: VideoVisibility.PUBLIC,
      };

      const result = await controller.actualizarMetadata(
        'abc',
        dto,
        'corr-id-1',
      );

      expect(mockSessionValidator.validar).toHaveBeenCalled();
      expect(mockMetadataService.actualizarMetadatos).toHaveBeenCalledWith(
        'abc',
        'usuario-pruebas-01',
        dto,
        'corr-id-1',
      );
      expect(result.metadata.version).toBe(2);
    });

    it('genera un correlationId si el header no viene', async () => {
      await controller.actualizarMetadata(
        'abc',
        { title: 'T', visibility: VideoVisibility.PUBLIC },
        undefined,
      );

      expect(mockMetadataService.actualizarMetadatos).toHaveBeenCalledWith(
        'abc',
        'usuario-pruebas-01',
        expect.objectContaining({ title: 'T' }),
        expect.any(String),
      );
    });
  });

  describe('GET /api/content/:contentId/metadata', () => {
    it('devuelve la última versión de metadatos', async () => {
      const result = await controller.obtenerMetadata('abc', 'corr-id-2');

      expect(mockMetadataService.obtenerMetadatos).toHaveBeenCalledWith(
        'abc',
        'usuario-pruebas-01',
      );
      expect(result.metadata?.version).toBe(2);
    });
  });

  describe('GET /api/content/:contentId', () => {
    it('devuelve la versión vigente junto con el historial completo', async () => {
      mockMetadataService.obtenerMetadatosConHistorial.mockResolvedValue({
        status: 200,
        contentId: 'abc',
        metadata: crearMetadataFixture({ id: 'mv-2', version: 2 }),
        historial: [
          crearMetadataFixture({ id: 'mv-2', version: 2 }),
          crearMetadataFixture({ id: 'mv-1', version: 1 }),
        ],
      });

      const result = await controller.obtenerMetadatosConHistorial(
        'abc',
        'corr-id-3',
      );

      expect(
        mockMetadataService.obtenerMetadatosConHistorial,
      ).toHaveBeenCalledWith('abc', 'usuario-pruebas-01');
      expect(result.metadata?.version).toBe(2);
      expect(result.historial).toHaveLength(2);
      expect(result.historial[0].version).toBe(2);
      expect(result.historial[1].version).toBe(1);
    });

    it('devuelve historial vacío y metadata null si el video no tiene metadatos', async () => {
      mockMetadataService.obtenerMetadatosConHistorial.mockResolvedValue({
        status: 200,
        contentId: 'abc',
        metadata: null,
        historial: [],
      });

      const result = await controller.obtenerMetadatosConHistorial('abc');

      expect(result.metadata).toBeNull();
      expect(result.historial).toEqual([]);
    });
  });

  describe('POST /api/content/:contentId/listo', () => {
    it('valida sesión y delega en videoStateService.marcarComoListo', async () => {
      const dto: UpdateMetadataDto = {
        title: 'Video Listo',
        visibility: VideoVisibility.PUBLIC,
      };

      const result = await controller.marcarComoListo('abc', dto, 'corr-listo');

      expect(mockSessionValidator.validar).toHaveBeenCalled();
      expect(result).toEqual({ contentId: 'abc', status: 'listo' });
    });
  });

  describe('GET /api/content/:contentId/metadata/versions/:version', () => {
    it('devuelve la versión puntual solicitada', async () => {
      const result = await controller.obtenerVersion('abc', 1);

      expect(mockMetadataService.obtenerVersion).toHaveBeenCalledWith(
        'abc',
        'usuario-pruebas-01',
        1,
      );
      expect(result.metadata.version).toBe(1);
    });
  });

  describe('GET /api/content', () => {
    it('delega en contentQueryService.obtenerContenidos con los parámetros recibidos', async () => {
      const query = { page: 1, size: 10 };
      const resultado = await controller.consultarCatalogo(query);

      expect(mockContentQueryService.obtenerContenidos).toHaveBeenCalledWith(
        query,
        'usuario-pruebas-01',
      );
      expect(resultado.totalItems).toBe(1);
      expect(resultado.items).toHaveLength(1);
    });

    it('propaga filtro por status, paginación y acepta correlationId', async () => {
      const query = { status: VideoStatus.LISTO, page: 2, size: 5 };
      await controller.consultarCatalogo(query, 'corr-catalogo-1');

      expect(mockContentQueryService.obtenerContenidos).toHaveBeenCalledWith(
        query,
        'usuario-pruebas-01',
      );
    });
  });

  describe('GET /api/content/:contentId/history (US-A2.5)', () => {
    const contentId = '11111111-1111-4111-8111-111111111111';

    it('valida sesión, delega en el servicio y devuelve estado actual e historial descendente', async () => {
      const resultado = await controller.obtenerHistorial(
        contentId,
        'corr-history-1',
      );

      expect(mockSessionValidator.validar).toHaveBeenCalledTimes(1);
      expect(
        mockMetadataService.obtenerHistorialConEstado,
      ).toHaveBeenCalledWith(contentId, 'usuario-pruebas-01');
      expect(resultado.contentId).toBe(contentId);
      expect(resultado.status).toBe(VideoStatus.LISTO);
      expect(resultado.currentMetadata?.version).toBe(2);
      expect(resultado.history.map((v) => v.version)).toEqual([2, 1]);
    });

    it('acepta peticiones sin header x-correlation-id', async () => {
      const resultado = await controller.obtenerHistorial(contentId, undefined);

      expect(mockSessionValidator.validar).toHaveBeenCalledTimes(1);
      expect(
        mockMetadataService.obtenerHistorialConEstado,
      ).toHaveBeenCalledWith(contentId, 'usuario-pruebas-01');
      expect(resultado.status).toBe(VideoStatus.LISTO);
    });

    it('devuelve currentMetadata null e history vacío para un borrador sin metadatos', async () => {
      mockMetadataService.obtenerHistorialConEstado.mockResolvedValue({
        contentId,
        status: VideoStatus.BORRADOR,
        currentMetadata: null,
        history: [],
      });

      const resultado = await controller.obtenerHistorial(contentId);

      expect(resultado.status).toBe(VideoStatus.BORRADOR);
      expect(resultado.currentMetadata).toBeNull();
      expect(resultado.history).toEqual([]);
    });

    it('propaga NotFoundException con CONTENT_NOT_FOUND cuando el contenido no existe', async () => {
      mockMetadataService.obtenerHistorialConEstado.mockRejectedValue(
        new NotFoundException({
          statusCode: 404,
          error: 'CONTENT_NOT_FOUND',
          message: 'Contenido no encontrado',
        }),
      );

      await expect(controller.obtenerHistorial(contentId)).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
