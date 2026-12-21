import { describe, expect, it, vi } from 'vitest';
import type { SessionValidator } from '../../../infrastructure/auth/session-validator.interface.js';
import type { ContentDownloadService } from '../services/content-download.service.js';
import { VideoDownloadController } from './video-download.controller.js';

describe('VideoDownloadController', () => {
  it('valida la sesión y genera una URL interna con la identidad autenticada', async () => {
    const sessionValidator = {
      validar: vi.fn<SessionValidator['validar']>().mockResolvedValue(true),
      obtenerIdentidad: vi
        .fn<SessionValidator['obtenerIdentidad']>()
        .mockResolvedValue({ sub: 'usuario-1' }),
    };
    const contentDownloadService = {
      obtenerUrlDescarga: vi
        .fn<ContentDownloadService['obtenerUrlDescarga']>()
        .mockResolvedValue({
          url: 'http://garage:3900/videos/signed',
          expiresIn: 3600,
          contentType: 'video/mp4',
          sizeBytes: 1024,
        }),
    };
    const controller = new VideoDownloadController(
      contentDownloadService as unknown as ContentDownloadService,
      sessionValidator,
    );
    const request = { headers: { authorization: 'Bearer test' } };

    await expect(
      controller.obtenerUrlDescarga(
        '11111111-1111-4111-8111-111111111111',
        'correlation-1',
        request,
      ),
    ).resolves.toEqual({
      url: 'http://garage:3900/videos/signed',
      expiresIn: 3600,
      contentType: 'video/mp4',
      sizeBytes: 1024,
    });
    expect(sessionValidator.validar).toHaveBeenCalledWith(request);
    expect(contentDownloadService.obtenerUrlDescarga).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'usuario-1',
    );
  });
});
