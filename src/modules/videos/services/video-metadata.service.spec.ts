import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { desc } from 'drizzle-orm';
import { metadataVersions } from '../../../db/schema.js';
import { VideoMetadataService } from './video-metadata.service.js';
import { VideoStatus, VideoVisibility } from '../video.entity.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';

interface MockDbOptions {
  /** Resultados de cada SELECT en orden de ejecución (se resuelven en .limit()) */
  selects?: unknown[][];
  /** Resultado del INSERT ... RETURNING */
  insertReturn?: unknown[];
}

function createMockDb(options: MockDbOptions = {}) {
  const { selects = [], insertReturn = [] } = options;
  const limitResults = selects.slice();

  const chain: any = {};
  chain.select = vi.fn(() => chain);
  chain.from = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(limitResults.shift() ?? []));
  chain.insert = vi.fn(() => chain);
  chain.values = vi.fn(() => chain);
  chain.update = vi.fn(() => chain);
  chain.set = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(insertReturn));
  // Permite awaitear la query sin limit() (p. ej. historial completo).
  chain.then = (
    resolve: (value: unknown[]) => unknown,
    reject: (reason: unknown) => unknown,
  ) => Promise.resolve(limitResults.shift() ?? []).then(resolve, reject);
  chain.transaction = vi.fn(
    async (callback: (tx: unknown) => Promise<unknown>) => callback(chain),
  );

  return chain;
}

function filaBase(overrides: Partial<any> = {}) {
  return {
    id: 'mv-1',
    videoId: 'abc',
    version: 1,
    title: 'Mi video',
    description: null,
    tags: null,
    visibility: 'public',
    createdAt: new Date('2026-09-28T12:00:00Z'),
    ...overrides,
  };
}

describe('VideoMetadataService.actualizarMetadatos', () => {
  let mockBroker: any;

  beforeEach(() => {
    mockBroker = { publish: vi.fn().mockResolvedValue(undefined) };
  });

  it('crea la versión 1 cuando el video no tiene metadatos previos', async () => {
    const fila = filaBase({
      version: 1,
      description: 'Una descripción',
      tags: ['educación', 'tutorial'],
    });
    const mockDb = createMockDb({
      selects: [[{ id: 'abc', status: 'borrador' }], []],
      insertReturn: [fila],
    });
    const service = new VideoMetadataService(mockDb, mockBroker);

    const dto: UpdateMetadataDto = {
      title: 'Mi video',
      description: 'Una descripción',
      tags: ['educación', 'tutorial'],
      visibility: VideoVisibility.PUBLIC,
    };

    const result = await service.actualizarMetadatos('abc', dto, 'corr-1');

    expect(result.status).toBe(200);
    expect(result.contentId).toBe('abc');
    expect(result.metadata.version).toBe(1);

    expect(mockDb.insert().values).toHaveBeenCalledWith({
      videoId: 'abc',
      version: 1,
      title: 'Mi video',
      description: 'Una descripción',
      tags: ['educación', 'tutorial'],
      visibility: 'public',
    });

    expect(mockBroker.publish).toHaveBeenCalledWith(
      'm1.metadata.updated',
      {
        contentId: 'abc',
        version: 1,
        title: 'Mi video',
        tags: ['educación', 'tutorial'],
        visibility: 'public',
        status: 'listo',
        description: 'Una descripción',
      },
      { correlationId: 'corr-1', tx: mockDb },
    );
  });

  it('incrementa la versión cuando ya existen metadatos', async () => {
    const fila = filaBase({ version: 3 });
    const mockDb = createMockDb({
      selects: [[{ id: 'abc' }], [{ version: 2 }]],
      insertReturn: [fila],
    });
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.actualizarMetadatos('abc', {
      title: 'Mi video',
      visibility: VideoVisibility.PRIVATE,
    });

    expect(result.metadata.version).toBe(3);
    expect(mockDb.insert().values).toHaveBeenCalledWith({
      videoId: 'abc',
      version: 3,
      title: 'Mi video',
      description: null,
      tags: null,
      visibility: 'private',
    });
    expect(mockBroker.publish).toHaveBeenCalledWith(
      'm1.metadata.updated',
      expect.objectContaining({ version: 3 }),
      expect.any(Object),
    );
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const service = new VideoMetadataService(mockDb, mockBroker);

    await expect(
      service.actualizarMetadatos('no-existe', {
        title: 'Mi video',
        visibility: VideoVisibility.PUBLIC,
      }),
    ).rejects.toThrow(NotFoundException);

    expect(mockBroker.publish).not.toHaveBeenCalled();
  });
});

describe('VideoMetadataService.obtenerMetadatos', () => {
  it('devuelve la última versión de metadatos', async () => {
    const fila = filaBase({ version: 3, tags: ['a'], visibility: 'private' });
    const mockDb = createMockDb({
      selects: [[{ id: 'abc' }], [fila]],
    });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.obtenerMetadatos('abc');

    expect(result.contentId).toBe('abc');
    expect(result.metadata).toEqual({
      id: 'mv-1',
      version: 3,
      title: 'Mi video',
      description: null,
      tags: ['a'],
      visibility: 'private',
      createdAt: new Date('2026-09-28T12:00:00Z'),
    });
  });

  it('devuelve metadata null si el video no tiene metadatos', async () => {
    const mockDb = createMockDb({ selects: [[{ id: 'abc' }], []] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.obtenerMetadatos('abc');

    expect(result.metadata).toBeNull();
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    await expect(service.obtenerMetadatos('no-existe')).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('VideoMetadataService.obtenerMetadatosConHistorial', () => {
  it('devuelve la versión vigente y el historial completo, de la más reciente a la más antigua', async () => {
    const v3 = filaBase({ id: 'mv-3', version: 3, title: 'Tercera' });
    const v2 = filaBase({ id: 'mv-2', version: 2, title: 'Segunda' });
    const v1 = filaBase({ id: 'mv-1', version: 1, title: 'Primera' });
    const mockDb = createMockDb({ selects: [[{ id: 'abc' }], [v3, v2, v1]] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.obtenerMetadatosConHistorial('abc');

    expect(result.contentId).toBe('abc');
    expect(result.metadata?.id).toBe('mv-3');
    expect(result.metadata?.version).toBe(3);
    expect(result.historial.map((m) => m.version)).toEqual([3, 2, 1]);
    expect(result.historial[2].title).toBe('Primera');
  });

  it('devuelve metadata null e historial vacío si el video no tiene metadatos', async () => {
    const mockDb = createMockDb({ selects: [[{ id: 'abc' }], []] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.obtenerMetadatosConHistorial('abc');

    expect(result.metadata).toBeNull();
    expect(result.historial).toEqual([]);
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    await expect(
      service.obtenerMetadatosConHistorial('no-existe'),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('VideoMetadataService.obtenerVersion', () => {
  it('devuelve la versión puntual solicitada', async () => {
    const fila = filaBase({ version: 3 });
    const mockDb = createMockDb({ selects: [[fila]] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    const result = await service.obtenerVersion('abc', 3);

    expect(result.metadata.version).toBe(3);
  });

  it('lanza NotFoundException si la versión no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker: any = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker);

    await expect(service.obtenerVersion('abc', 99)).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('VideoMetadataService.obtenerHistorialConEstado (US-A2.5)', () => {
  const NOW = new Date('2026-10-15T15:35:00.000Z');
  const CONTENT_ID = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ejecuta un LEFT JOIN entre videos y metadata_versions ordenado por version descendente y devuelve estado + historial', async () => {
    const v3 = filaBase({
      id: 'mv-3',
      videoId: CONTENT_ID,
      version: 3,
      title: 'Tercera versión',
      description: 'Desc v3',
      tags: ['nestjs', 'v3'],
      visibility: 'public',
      createdAt: new Date(NOW.getTime()),
    });
    const v2 = filaBase({
      id: 'mv-2',
      videoId: CONTENT_ID,
      version: 2,
      title: 'Segunda versión',
      description: 'Desc v2',
      tags: ['nestjs'],
      visibility: 'unlisted',
      createdAt: new Date(NOW.getTime() - 60_000),
    });
    const v1 = filaBase({
      id: 'mv-1',
      videoId: CONTENT_ID,
      version: 1,
      title: 'Primera versión',
      description: null,
      tags: null,
      visibility: 'private',
      createdAt: new Date(NOW.getTime() - 120_000),
    });

    const mockDb = createMockDb({
      selects: [
        [
          { videoId: CONTENT_ID, videoStatus: 'listo', metadata: v3 },
          { videoId: CONTENT_ID, videoStatus: 'listo', metadata: v2 },
          { videoId: CONTENT_ID, videoStatus: 'listo', metadata: v1 },
        ],
      ],
    });
    const mockBroker = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker as never);

    const resultado = await service.obtenerHistorialConEstado(CONTENT_ID);

    expect(mockDb.select).toHaveBeenCalledTimes(1);
    expect(mockDb.leftJoin).toHaveBeenCalledTimes(1);
    expect(mockDb.orderBy).toHaveBeenCalledWith(desc(metadataVersions.version));
    expect(mockBroker.publish).not.toHaveBeenCalled();

    expect(resultado.contentId).toBe(CONTENT_ID);
    expect(resultado.status).toBe(VideoStatus.LISTO);
    expect(resultado.currentMetadata).toEqual({
      id: 'mv-3',
      version: 3,
      title: 'Tercera versión',
      description: 'Desc v3',
      tags: ['nestjs', 'v3'],
      visibility: VideoVisibility.PUBLIC,
      createdAt: new Date(NOW.getTime()),
    });
    expect(resultado.history.map((m) => m.version)).toEqual([3, 2, 1]);
    expect(resultado.history[0]).toEqual(resultado.currentMetadata);
    expect(resultado.history[2].title).toBe('Primera versión');
  });

  it('devuelve status actual, currentMetadata null e history vacío cuando el video aún no tiene versiones de metadatos', async () => {
    const mockDb = createMockDb({
      selects: [
        [{ videoId: CONTENT_ID, videoStatus: 'borrador', metadata: null }],
      ],
    });
    const mockBroker = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker as never);

    const resultado = await service.obtenerHistorialConEstado(CONTENT_ID);

    expect(resultado).toMatchObject({
      contentId: CONTENT_ID,
      status: VideoStatus.BORRADOR,
      currentMetadata: null,
      history: [],
    });
    expect(mockBroker.publish).not.toHaveBeenCalled();
  });

  it.each(Object.values(VideoStatus))(
    'refleja fielmente el estado editorial "%s" del video',
    async (estado) => {
      const mockDb = createMockDb({
        selects: [
          [{ videoId: CONTENT_ID, videoStatus: estado, metadata: null }],
        ],
      });
      const mockBroker = { publish: vi.fn() };
      const service = new VideoMetadataService(mockDb, mockBroker as never);

      const resultado = await service.obtenerHistorialConEstado(CONTENT_ID);

      expect(resultado.status).toBe(estado);
    },
  );

  it('lanza NotFoundException con código CONTENT_NOT_FOUND cuando el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker = { publish: vi.fn() };
    const service = new VideoMetadataService(mockDb, mockBroker as never);

    let errorCapturado: unknown;
    try {
      await service.obtenerHistorialConEstado(CONTENT_ID);
    } catch (error) {
      errorCapturado = error;
    }

    expect(errorCapturado).toBeInstanceOf(NotFoundException);
    expect((errorCapturado as NotFoundException).getStatus()).toBe(404);
    expect((errorCapturado as NotFoundException).getResponse()).toMatchObject({
      statusCode: 404,
      error: 'CONTENT_NOT_FOUND',
      message: expect.any(String),
    });
    expect(mockBroker.publish).not.toHaveBeenCalled();
  });

  it.todo(
    'lanza 404 CONTENT_NOT_FOUND si el video no pertenece al creador autenticado (pendiente de identidad de creador desde Módulo 4)',
  );
});
