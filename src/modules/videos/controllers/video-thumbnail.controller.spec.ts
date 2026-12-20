import 'reflect-metadata';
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
  BadRequestException,
  Logger,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { VideoThumbnailController } from './video-thumbnail.controller.js';
import { VideoThumbnailService } from '../services/video-thumbnail.service.js';
import type { SessionValidator } from '../../../infrastructure/auth/session-validator.interface.js';

const VALID_UUID = '11111111-1111-4111-8111-111111111111';
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

// Vite/esbuild no emite design:paramtypes; se registra solo si falta para que Nest resuelva la DI en tests HTTP.
if (!Reflect.hasMetadata('design:paramtypes', VideoThumbnailController)) {
  Reflect.defineMetadata(
    'design:paramtypes',
    [VideoThumbnailService, Object],
    VideoThumbnailController,
  );
}

describe('VideoThumbnailController (POST /api/content/:id/thumbnail)', () => {
  let app: INestApplication;
  let controller: VideoThumbnailController;
  let mockThumbnailService: {
    subirMiniatura: Mock<VideoThumbnailService['subirMiniatura']>;
  };
  let mockSessionValidator: {
    validar: Mock<SessionValidator['validar']>;
    obtenerIdentidad: Mock<SessionValidator['obtenerIdentidad']>;
  };

  beforeEach(async () => {
    mockThumbnailService = {
      subirMiniatura: vi
        .fn<VideoThumbnailService['subirMiniatura']>()
        .mockResolvedValue({
          contentId: VALID_UUID,
          thumbnailUrl: `s3://thumbnails/${VALID_UUID}/thumbnail.jpg`,
        }),
    };

    mockSessionValidator = {
      validar: vi.fn<SessionValidator['validar']>().mockResolvedValue(true),
      obtenerIdentidad: vi
        .fn<SessionValidator['obtenerIdentidad']>()
        .mockResolvedValue({ sub: 'usuario-pruebas-01' }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [VideoThumbnailController],
      providers: [
        { provide: VideoThumbnailService, useValue: mockThumbnailService },
        { provide: 'SESSION_VALIDATOR', useValue: mockSessionValidator },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    controller = moduleRef.get(VideoThumbnailController);
  });

  afterEach(async () => {
    await app.close();
  });

  it('devuelve 400 cuando falta el archivo (campo "file")', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/content/${VALID_UUID}/thumbnail`)
      .expect(400);

    expect(res.body).toMatchObject({ statusCode: 400 });
    expect(mockSessionValidator.validar).toHaveBeenCalledTimes(1);
    expect(mockThumbnailService.subirMiniatura).not.toHaveBeenCalled();

    await expect(
      controller.subirMiniatura(VALID_UUID, undefined, 'corr-missing'),
    ).rejects.toThrow(BadRequestException);
  });

  it('rechaza con error de validación (400) cuando el parámetro :id no es un UUID válido', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/content/no-es-un-uuid/thumbnail')
      .attach('file', JPG_BYTES, {
        filename: 'thumb.jpg',
        contentType: 'image/jpeg',
      })
      .expect(400);

    expect(res.body).toMatchObject({ statusCode: 400 });
    expect(mockThumbnailService.subirMiniatura).not.toHaveBeenCalled();
  });

  it('acepta y propaga el header x-correlation-id en el flujo hacia el servicio', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const correlationId = 'corr-thumb-123';

    await request(app.getHttpServer())
      .post(`/api/content/${VALID_UUID}/thumbnail`)
      .set('x-correlation-id', correlationId)
      .attach('file', JPG_BYTES, {
        filename: 'thumb.jpg',
        contentType: 'image/jpeg',
      })
      .expect(200);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[CorrelationID: ${correlationId}]`),
    );
    expect(mockThumbnailService.subirMiniatura).toHaveBeenCalledWith(
      VALID_UUID,
      'usuario-pruebas-01',
      expect.objectContaining({
        buffer: JPG_BYTES,
        mimetype: 'image/jpeg',
      }),
    );
  });

  it('responde 200 con contentId y thumbnailUrl en el caso exitoso', async () => {
    const res = await request(app.getHttpServer())
      .post(`/api/content/${VALID_UUID}/thumbnail`)
      .attach('file', JPG_BYTES, {
        filename: 'thumb.jpg',
        contentType: 'image/jpeg',
      })
      .expect(200);

    expect(res.body).toEqual({
      contentId: VALID_UUID,
      thumbnailUrl: `s3://thumbnails/${VALID_UUID}/thumbnail.jpg`,
    });
    expect(mockSessionValidator.validar).toHaveBeenCalledTimes(1);
    expect(mockThumbnailService.subirMiniatura).toHaveBeenCalledTimes(1);
  });
});
