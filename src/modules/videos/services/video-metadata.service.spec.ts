import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from 'vitest';
import { NotFoundException } from '@nestjs/common';
import { desc } from 'drizzle-orm';
import { metadataVersions } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import type { MessageBrokerService } from '../../../infrastructure/messaging/message-broker.service.js';
import { VideoMetadataService } from './video-metadata.service.js';
import { VideoStatus, VideoVisibility } from '../video.entity.js';
import { UpdateMetadataDto } from '../dto/update-metadata.dto.js';

type FilaMetadata = typeof metadataVersions.$inferSelect;
const OWNER_ID = 'usuario-pruebas-01';

interface MockDbOptions {
  /** Resultados de cada SELECT en orden de ejecución (se resuelven en .limit()) */
  selects?: unknown[][];
  /** Resultado del INSERT ... RETURNING */
  insertReturn?: unknown[];
}

interface MockDbChain {
  select: Mock<() => MockDbChain>;
  from: Mock<() => MockDbChain>;
  leftJoin: Mock<() => MockDbChain>;
  innerJoin: Mock<() => MockDbChain>;
  where: Mock<() => MockDbChain>;
  for: Mock<() => MockDbChain>;
  orderBy: Mock<() => Promise<unknown[]> & MockDbChain>;
  limit: Mock<() => Promise<unknown[]>>;
  insert: Mock<() => MockDbChain>;
  values: Mock<() => MockDbChain>;
  update: Mock<() => MockDbChain>;
  set: Mock<() => MockDbChain>;
  returning: Mock<() => Promise<unknown[]>>;
  transaction: Mock<
    (callback: (tx: unknown) => Promise<unknown>) => Promise<unknown>
  >;
}

function createMockDb(options: MockDbOptions = {}): MockDbChain {
  const { selects = [], insertReturn = [] } = options;
  const limitResults = selects.slice();

  const chain: MockDbChain = {
    select: vi.fn(() => chain),
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    for: vi.fn(() => chain),
    orderBy: vi.fn(() => {
      let consumed = false;
      const queryPromise = Promise.resolve().then(() => {
        if (consumed) return [];
        consumed = true;
        return limitResults.shift() ?? [];
      });
      return Object.assign(queryPromise, {
        ...chain,
        limit: vi.fn(() => {
          consumed = true;
          return Promise.resolve(limitResults.shift() ?? []);
        }),
      });
    }),
    limit: vi.fn(() => Promise.resolve(limitResults.shift() ?? [])),
    insert: vi.fn(() => chain),
    values: vi.fn(() => chain),
    update: vi.fn(() => chain),
    set: vi.fn(() => chain),
    returning: vi.fn(() => Promise.resolve(insertReturn)),
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback(chain),
    ),
  };

  return chain;
}

function createMockBroker(): {
  publish: Mock<MessageBrokerService['publish']>;
} {
  return {
    publish: vi.fn<MessageBrokerService['publish']>().mockResolvedValue({
      id: 'evt-1',
      type: 'm1.metadata.updated',
      version: 1,
      timestamp: '2026-09-28T12:00:00.000Z',
      correlationId: 'corr-1',
      causationId: null,
      source: 'module-1',
      payload: {},
    }),
  };
}

function filaBase(overrides: Partial<FilaMetadata> = {}): FilaMetadata {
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
  let mockBroker: { publish: Mock<MessageBrokerService['publish']> };

  beforeEach(() => {
    mockBroker = createMockBroker();
  });

  it('crea la versión 1 cuando el video no tiene metadatos previos', async () => {
    const fila = filaBase({
      version: 1,
      description: 'Una descripción',
      tags: ['educación', 'tutorial'],
    });
    const mockDb = createMockDb({
      selects: [[{ id: 'abc', status: 'borrador', owner_id: OWNER_ID }], []],
      insertReturn: [fila],
    });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const dto: UpdateMetadataDto = {
      title: 'Mi video',
      description: 'Una descripción',
      tags: ['educación', 'tutorial'],
      visibility: VideoVisibility.PUBLIC,
    };

    const result = await service.actualizarMetadatos(
      'abc',
      OWNER_ID,
      dto,
      'corr-1',
    );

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
        ownerId: OWNER_ID,
        version: 1,
        title: 'Mi video',
        tags: ['educación', 'tutorial'],
        visibility: 'public',
        status: 'listo',
        description: 'Una descripción',
      },
      { correlationId: 'corr-1', tx: mockDb, eventVersion: 2 },
    );
  });

  it('incrementa la versión cuando ya existen metadatos', async () => {
    const fila = filaBase({ version: 3 });
    const mockDb = createMockDb({
      selects: [
        [{ id: 'abc', owner_id: OWNER_ID }],
        [
          filaBase({
            version: 2,
            title: 'Título anterior',
            description: 'Descripción anterior',
            tags: ['anterior'],
          }),
        ],
      ],
      insertReturn: [fila],
    });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.actualizarMetadatos('abc', OWNER_ID, {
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
      expect.objectContaining({ ownerId: OWNER_ID, version: 3 }),
      expect.any(Object),
    );
  });

  it('devuelve la versión vigente sin insertar ni emitir evento si la metadata es equivalente', async () => {
    const actual = filaBase({ version: 4 });
    const mockDb = createMockDb({
      selects: [[{ id: 'abc', status: 'listo', owner_id: OWNER_ID }], [actual]],
    });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.actualizarMetadatos('abc', OWNER_ID, {
      title: ' Mi video ',
      description: '   ',
      tags: [],
      visibility: VideoVisibility.PUBLIC,
    });

    expect(result.metadata.version).toBe(4);
    expect(result.metadata.id).toBe(actual.id);
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockBroker.publish).not.toHaveBeenCalled();
  });

  it('conserva el evento si la metadata coincide pero el video aún debe salir de borrador', async () => {
    const actual = filaBase({ version: 4 });
    const mockDb = createMockDb({
      selects: [
        [{ id: 'abc', status: 'borrador', owner_id: OWNER_ID }],
        [actual],
      ],
    });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.actualizarMetadatos('abc', OWNER_ID, {
      title: actual.title,
      visibility: VideoVisibility.PUBLIC,
    });

    expect(result.metadata.version).toBe(4);
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update().set).toHaveBeenCalledWith({ status: 'listo' });
    expect(mockBroker.publish).toHaveBeenCalledWith(
      'm1.metadata.updated',
      expect.objectContaining({ version: 4, status: 'listo' }),
      expect.any(Object),
    );
  });

  it('rechaza contenido legado sin propietario sin guardar metadata ni emitir evento', async () => {
    const mockDb = createMockDb({
      selects: [[{ id: 'abc', status: 'borrador', owner_id: null }]],
    });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    await expect(
      service.actualizarMetadatos('abc', OWNER_ID, {
        title: 'Mi video',
        visibility: VideoVisibility.PUBLIC,
      }),
    ).rejects.toThrow(NotFoundException);

    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockBroker.publish).not.toHaveBeenCalled();
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    await expect(
      service.actualizarMetadatos('no-existe', OWNER_ID, {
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
      selects: [[{ id: 'abc', ownerId: OWNER_ID }], [fila]],
    });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.obtenerMetadatos('abc', OWNER_ID);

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
    const mockDb = createMockDb({
      selects: [[{ id: 'abc', ownerId: OWNER_ID }], []],
    });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.obtenerMetadatos('abc', OWNER_ID);

    expect(result.metadata).toBeNull();
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    await expect(
      service.obtenerMetadatos('no-existe', OWNER_ID),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('VideoMetadataService.obtenerMetadatosConHistorial', () => {
  it('devuelve la versión vigente y el historial completo, de la más reciente a la más antigua', async () => {
    const v3 = filaBase({ id: 'mv-3', version: 3, title: 'Tercera' });
    const v2 = filaBase({ id: 'mv-2', version: 2, title: 'Segunda' });
    const v1 = filaBase({ id: 'mv-1', version: 1, title: 'Primera' });
    const mockDb = createMockDb({
      selects: [[{ metadata: v3 }, { metadata: v2 }, { metadata: v1 }]],
    });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.obtenerMetadatosConHistorial('abc', OWNER_ID);

    expect(result.contentId).toBe('abc');
    expect(result.metadata?.id).toBe('mv-3');
    expect(result.metadata?.version).toBe(3);
    expect(result.historial.map((m) => m.version)).toEqual([3, 2, 1]);
    expect(result.historial[2].title).toBe('Primera');
  });

  it('devuelve metadata null e historial vacío si el video no tiene metadatos', async () => {
    const mockDb = createMockDb({ selects: [[{ metadata: null }]] });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.obtenerMetadatosConHistorial('abc', OWNER_ID);

    expect(result.metadata).toBeNull();
    expect(result.historial).toEqual([]);
  });

  it('lanza NotFoundException si el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    await expect(
      service.obtenerMetadatosConHistorial('no-existe', OWNER_ID),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('VideoMetadataService.obtenerVersion', () => {
  it('devuelve la versión puntual solicitada', async () => {
    const fila = filaBase({ version: 3 });
    const mockDb = createMockDb({ selects: [[{ metadata: fila }]] });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    const result = await service.obtenerVersion('abc', OWNER_ID, 3);

    expect(result.metadata.version).toBe(3);
  });

  it('lanza NotFoundException si la versión no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker = createMockBroker();
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as unknown as MessageBrokerService,
    );

    await expect(service.obtenerVersion('abc', OWNER_ID, 99)).rejects.toThrow(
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
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as never,
    );

    const resultado = await service.obtenerHistorialConEstado(
      CONTENT_ID,
      OWNER_ID,
    );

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
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as never,
    );

    const resultado = await service.obtenerHistorialConEstado(
      CONTENT_ID,
      OWNER_ID,
    );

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
      const service = new VideoMetadataService(
        mockDb as unknown as DrizzleDb,
        mockBroker as never,
      );

      const resultado = await service.obtenerHistorialConEstado(
        CONTENT_ID,
        OWNER_ID,
      );

      expect(resultado.status).toBe(estado);
    },
  );

  it('lanza NotFoundException con código CONTENT_NOT_FOUND cuando el video no existe', async () => {
    const mockDb = createMockDb({ selects: [[]] });
    const mockBroker = { publish: vi.fn() };
    const service = new VideoMetadataService(
      mockDb as unknown as DrizzleDb,
      mockBroker as never,
    );

    let errorCapturado: unknown;
    try {
      await service.obtenerHistorialConEstado(CONTENT_ID, OWNER_ID);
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
});
