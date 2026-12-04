import { describe, it, expect, vi } from 'vitest';
import { desc } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { videos, type VideoRow } from '../../../db/schema.js';
import type { DrizzleDb } from '../../../db/types.js';
import type { GetContentQueryDto } from '../dto/get-content.dto.js';
import { VideoStatus } from '../video.entity.js';
import { ContentQueryService } from './content-query.service.js';

interface MockDbOptions {
  items?: VideoRow[];
  total?: number;
}

interface MockQueryChain {
  from: () => MockQueryChain;
  where: (condition: unknown) => MockQueryChain;
  orderBy: (...args: unknown[]) => MockQueryChain;
  limit: (limitVal: number) => MockQueryChain;
  offset: (offsetVal: number) => MockQueryChain;
  then: (
    onFulfilled?: ((value: unknown) => unknown) | null,
    onRejected?: ((reason: unknown) => unknown) | null,
  ) => Promise<unknown>;
}

const crearVideoRowFixture = (id: string): VideoRow => ({
  id,
  status: 'borrador',
  scheduled_at: null,
  youtube_url: null,
  thumbnail_url: null,
  filename: `${id}.mp4`,
  object_key: `${id}/${id}.mp4`,
  minio_upload_id: `upload-${id}`,
  size_bytes: 1024,
  checksum_sha256: null,
  checksum_declarado: null,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
});

// Doble del query builder de Drizzle para select, where dinámico, limit, offset y count paralelo
function createMockDb(options: MockDbOptions = {}) {
  const items = options.items ?? [];
  const total = options.total ?? items.length;

  const queries: Array<{
    isCount: boolean;
    whereClause: unknown;
    orderByArgs?: unknown[];
    limitValue?: number;
    offsetValue?: number;
  }> = [];

  const selectMock = vi.fn((fields?: unknown) => {
    const isCount = fields !== undefined;
    const currentQuery = {
      isCount,
      whereClause: undefined as unknown,
      orderByArgs: undefined as unknown[] | undefined,
      limitValue: undefined as number | undefined,
      offsetValue: undefined as number | undefined,
    };

    const chain: MockQueryChain = {
      from: vi.fn(() => chain),
      where: vi.fn((condition: unknown) => {
        currentQuery.whereClause = condition;
        return chain;
      }),
      orderBy: vi.fn((...args: unknown[]) => {
        currentQuery.orderByArgs = args;
        return chain;
      }),
      limit: vi.fn((limitVal: number) => {
        currentQuery.limitValue = limitVal;
        return chain;
      }),
      offset: vi.fn((offsetVal: number) => {
        currentQuery.offsetValue = offsetVal;
        return chain;
      }),
      then: vi.fn(
        (
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) => {
          const result = isCount ? [{ count: total }] : items;
          return Promise.resolve(result).then(onFulfilled, onRejected);
        },
      ),
    };

    queries.push(currentQuery);
    return chain;
  });

  const db = {
    select: selectMock,
  };

  return { db: db as unknown as DrizzleDb, selectMock, queries };
}

describe('ContentQueryService.obtenerContenidos', () => {
  it('aplica valores por defecto (page=1, size=10) cuando no vienen definidos en el query', async () => {
    const { db, queries } = createMockDb({
      items: [crearVideoRowFixture('video-default')],
      total: 1,
    });
    const service = new ContentQueryService(db);

    const resultado = await service.obtenerContenidos({} as GetContentQueryDto);

    expect(resultado.currentPage).toBe(1);
    expect(resultado.totalItems).toBe(1);
    expect(resultado.totalPages).toBe(1);

    const itemsQuery = queries.find((q) => !q.isCount);
    expect(itemsQuery?.limitValue).toBe(10);
    expect(itemsQuery?.offsetValue).toBe(0);
  });

  it('aplica limit y offset correctos para la primera página', async () => {
    const { db, queries } = createMockDb({
      items: [crearVideoRowFixture('video-1')],
      total: 1,
    });
    const service = new ContentQueryService(db);

    const resultado = await service.obtenerContenidos({ page: 1, size: 10 });

    expect(resultado.currentPage).toBe(1);
    expect(resultado.totalItems).toBe(1);
    expect(resultado.totalPages).toBe(1);

    const itemsQuery = queries.find((q) => !q.isCount);
    expect(itemsQuery?.limitValue).toBe(10);
    expect(itemsQuery?.offsetValue).toBe(0);
  });

  it('calcula offset correctamente para páginas posteriores', async () => {
    const { db, queries } = createMockDb({
      items: [crearVideoRowFixture('video-31')],
      total: 50,
    });
    const service = new ContentQueryService(db);

    const resultado = await service.obtenerContenidos({ page: 3, size: 15 });

    expect(resultado.currentPage).toBe(3);
    expect(resultado.totalItems).toBe(50);
    expect(resultado.totalPages).toBe(4);

    const itemsQuery = queries.find((q) => !q.isCount);
    expect(itemsQuery?.limitValue).toBe(15);
    expect(itemsQuery?.offsetValue).toBe(30);
  });

  it('aplica filtro where por status cuando se proporciona en el query', async () => {
    const { db, queries } = createMockDb({ items: [], total: 0 });
    const service = new ContentQueryService(db);

    await service.obtenerContenidos({
      page: 1,
      size: 10,
      status: VideoStatus.LISTO,
    });

    const itemsQuery = queries.find((q) => !q.isCount);
    const countQuery = queries.find((q) => q.isCount);

    expect(itemsQuery?.whereClause).toBeDefined();
    expect(countQuery?.whereClause).toBeDefined();
  });

  it('no aplica filtro where por status cuando es omitido', async () => {
    const { db, queries } = createMockDb({ items: [], total: 0 });
    const service = new ContentQueryService(db);

    await service.obtenerContenidos({ page: 1, size: 10 });

    const itemsQuery = queries.find((q) => !q.isCount);
    const countQuery = queries.find((q) => q.isCount);

    expect(itemsQuery?.whereClause).toBeUndefined();
    expect(countQuery?.whereClause).toBeUndefined();
  });

  it('ejecuta la consulta de items y el count en paralelo', async () => {
    const { db, selectMock, queries } = createMockDb({
      items: [crearVideoRowFixture('v-1')],
      total: 1,
    });
    const service = new ContentQueryService(db);

    await service.obtenerContenidos({ page: 1, size: 10 });

    expect(selectMock).toHaveBeenCalledTimes(2);
    expect(queries).toHaveLength(2);
    expect(queries.some((q) => q.isCount)).toBe(true);
    expect(queries.some((q) => !q.isCount)).toBe(true);
  });

  it('devuelve estructura vacía y 0 páginas cuando no hay resultados', async () => {
    const { db } = createMockDb({ items: [], total: 0 });
    const service = new ContentQueryService(db);

    const resultado = await service.obtenerContenidos({
      page: 1,
      size: 10,
      status: VideoStatus.PUBLICADO,
    });

    expect(resultado).toEqual({
      items: [],
      totalItems: 0,
      totalPages: 0,
      currentPage: 1,
    });
  });

  it('ordena por created_at descendente y desempata por id descendente', async () => {
    const { db, queries } = createMockDb({ items: [], total: 0 });
    const service = new ContentQueryService(db);

    await service.obtenerContenidos({ page: 1, size: 10 });

    const itemsQuery = queries.find((q) => !q.isCount);
    expect(itemsQuery?.orderByArgs).toHaveLength(2);
    expect(itemsQuery?.orderByArgs).toEqual([
      desc(videos.created_at),
      desc(videos.id),
    ]);
  });
});

describe('Índice en base de datos (PostgreSQL)', () => {
  it('define un índice sobre la columna status en la tabla videos', () => {
    const config = getTableConfig(videos);
    const indiceStatus = config.indexes.find(
      (idx) =>
        idx.config.name === 'videos_status_idx' ||
        idx.config.columns.some(
          (col) => 'name' in col && col.name === 'status',
        ),
    );

    expect(indiceStatus).toBeDefined();
  });
});
