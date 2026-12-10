import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoStatus, VideoVisibility } from '../video.entity.js';
import {
  ContentHistoryResponseDto,
  ContentNotFoundErrorDto,
  MetadataVersionItemDto,
} from './content-history.dto.js';

const NOW = new Date('2026-10-15T15:35:00.000Z');

describe('ContentHistoryResponseDto (US-A2.5 · DTO de salida)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('instancia correctamente el estado actual del video junto con el historial ordenado', () => {
    const creadaV1 = new Date(NOW.getTime() - 60_000);
    const creadaV2 = new Date(NOW.getTime());

    const v2 = new MetadataVersionItemDto({
      id: 'mv-2',
      version: 2,
      title: 'Título v2',
      description: 'Descripción v2',
      tags: ['nestjs', 'drizzle'],
      visibility: VideoVisibility.PUBLIC,
      createdAt: creadaV2,
    });
    const v1 = new MetadataVersionItemDto({
      id: 'mv-1',
      version: 1,
      title: 'Título v1',
      description: null,
      tags: null,
      visibility: VideoVisibility.PRIVATE,
      createdAt: creadaV1,
    });

    const respuesta = new ContentHistoryResponseDto({
      contentId: '11111111-1111-4111-8111-111111111111',
      status: VideoStatus.LISTO,
      currentMetadata: v2,
      history: [v2, v1],
    });

    expect(respuesta).toBeInstanceOf(ContentHistoryResponseDto);
    expect(respuesta.contentId).toBe('11111111-1111-4111-8111-111111111111');
    expect(respuesta.status).toBe(VideoStatus.LISTO);
    expect(respuesta.currentMetadata).toEqual(v2);
    expect(respuesta.history).toEqual([v2, v1]);
    expect(respuesta.history.map((item) => item.version)).toEqual([2, 1]);
  });

  it('inicializa currentMetadata en null y history vacío cuando el video aún no tiene metadatos', () => {
    const respuesta = new ContentHistoryResponseDto({
      contentId: '22222222-2222-4222-8222-222222222222',
      status: VideoStatus.BORRADOR,
    });

    expect(respuesta.status).toBe(VideoStatus.BORRADOR);
    expect(respuesta.currentMetadata).toBeNull();
    expect(respuesta.history).toEqual([]);
  });

  it.each(Object.values(VideoStatus))(
    'admite el estado editorial "%s"',
    (status) => {
      const respuesta = new ContentHistoryResponseDto({
        contentId: '33333333-3333-4333-8333-333333333333',
        status,
        currentMetadata: null,
        history: [],
      });

      expect(respuesta.status).toBe(status);
    },
  );
});

describe('ContentNotFoundErrorDto (US-A2.5 · Error 404 acordado)', () => {
  it('estructura el error 404 con el código acordado CONTENT_NOT_FOUND', () => {
    const error = new ContentNotFoundErrorDto({
      statusCode: 404,
      error: 'CONTENT_NOT_FOUND',
      message: 'Contenido no encontrado',
    });

    expect(error).toEqual({
      statusCode: 404,
      error: 'CONTENT_NOT_FOUND',
      message: 'Contenido no encontrado',
    });
  });
});
