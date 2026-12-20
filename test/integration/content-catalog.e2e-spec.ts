import '@dotenvx/dotenvx/config';

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Test } from '@nestjs/testing';
import { and, count, eq, inArray } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import request from 'supertest';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { MessageBrokerService } from '../../src/infrastructure/messaging/message-broker.service.js';
import * as schema from '../../src/db/schema.js';
import type { VideoStatusValue } from '../../src/db/schema.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

/**
 * US-A6 · Catálogo de contenidos — pruebas de integración E2E.
 *
 * Levanta la AppModule REAL (sin mocks) contra la infraestructura de
 * `docker-compose.test.yml` (PostgreSQL en tmpfs + Garage). A propósito NO se
 * registra un ValidationPipe global: el 400 de `GET /api/content` debe venir del
 * pipe propio del endpoint, sin depender del bootstrap de `main.ts`.
 *
 * Las pruebas consultan el catálogo como el propietario de los registros
 * sembrados; los totales se comparan contra su línea base.
 */

const ESTADOS: VideoStatusValue[] = [
  'borrador',
  'listo',
  'programado',
  'publicado',
];

/** Distribución sembrada por estado: 3 + 2 + 1 + 1 = 7 videos. */
const SEMBRADOS_POR_ESTADO: Record<VideoStatusValue, number> = {
  borrador: 3,
  listo: 2,
  programado: 1,
  publicado: 1,
};
const TOTAL_SEMBRADOS = 7;
const OWNER_ID = '33333333-3333-4333-8333-333333333333';

/** Futuro lejano: ningún video de otra suite puede ordenarse por delante. */
const BASE_FECHA = Date.UTC(2999, 0, 1);
const BASE_FECHA_EMPATADOS = Date.UTC(3000, 0, 1);

interface VideoCatalogo {
  id: string;
  status: VideoStatusValue;
  filename: string;
  object_key: string;
  size_bytes: number;
  created_at: string;
}

interface RespuestaCatalogo {
  items: VideoCatalogo[];
  totalItems: number;
  totalPages: number;
  currentPage: number;
}

/**
 * Valores por defecto idénticos a los de `docker-compose.test.yml`. Solo se
 * aplican si la variable no vino ya del entorno / `.env` (cargado por dotenvx),
 * así que funcionan igual con `localhost:5434` que dentro de la red de Docker.
 */
function aplicarDefaultsDeEntornoDePrueba(): void {
  process.env.POSTGRES_USER ??= 'test_pubtube';
  process.env.POSTGRES_PASSWORD ??= 'test_pubtube_secret';
  process.env.POSTGRES_HOST ??= 'localhost';
  process.env.POSTGRES_PORT ??= '5434';
  process.env.POSTGRES_DB ??= 'test_pubtube_db';

  process.env.MINIO_ENDPOINT ??= 'localhost';
  process.env.MINIO_PORT ??= '9100';
  process.env.MINIO_API_PORT ??= '9100';
  process.env.MINIO_ACCESS_KEY ??= 'testminioadmin';
  process.env.MINIO_SECRET_KEY ??= 'testminioadminsecret';
  process.env.MINIO_BUCKET_CONTENT ??= 'videos';
  process.env.MINIO_BUCKET_THUMBNAILS ??= 'thumbnails';
}

function construirDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const { POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_HOST } = process.env;
  const { POSTGRES_PORT, POSTGRES_DB } = process.env;
  return `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB}`;
}

async function esperarBaseDeDatos(pool: Pool, timeoutMs = 45_000) {
  const limite = Date.now() + timeoutMs;
  let ultimoError: unknown;
  while (Date.now() < limite) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (error) {
      ultimoError = error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  const { host, pathname } = new URL(construirDatabaseUrl());
  const codigo =
    (ultimoError as { code?: string } | undefined)?.code ?? String(ultimoError);
  throw new Error(
    `PostgreSQL de pruebas no disponible en ${host}${pathname} tras ${timeoutMs} ms (${codigo}). ` +
      '¿Está levantado docker-compose.test.yml y se cargó .env.test?',
  );
}

describe('US-A6 · Catálogo de contenidos (E2E con PostgreSQL real)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;
  let publishSpy: MockInstance<MessageBrokerService['publish']>;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;

  const videosCreados: string[] = [];
  /** Sembrados ordenados como los devuelve el catálogo (más reciente primero). */
  let sembradosDesc: Array<typeof schema.videos.$inferSelect> = [];
  let lineaBase: Record<VideoStatusValue, number>;
  let totalBase: number;

  function sufijoUnico() {
    return randomUUID();
  }

  async function contarPorEstado(estado: VideoStatusValue): Promise<number> {
    const [fila] = await db
      .select({ total: count() })
      .from(schema.videos)
      .where(
        and(
          eq(schema.videos.status, estado),
          eq(schema.videos.owner_id, OWNER_ID),
        ),
      );
    return Number(fila.total);
  }

  /** Inserta un video con estado y `created_at` controlados. */
  function filaDeVideo(
    status: VideoStatusValue,
    createdAt: Date,
  ): typeof schema.videos.$inferInsert {
    const sufijo = sufijoUnico();
    return {
      status,
      filename: `catalogo-${sufijo}.mp4`,
      object_key: `e2e-catalogo/${sufijo}.mp4`,
      minio_upload_id: `upload-${sufijo}`,
      size_bytes: 1_048_576,
      owner_id: OWNER_ID,
      created_at: createdAt,
      ...(status === 'programado'
        ? { scheduled_at: new Date(createdAt.getTime() + 3_600_000) }
        : {}),
      ...(status === 'publicado'
        ? { youtube_url: `https://youtube.test/watch?v=${sufijo}` }
        : {}),
    };
  }

  function getCatalogo(query?: object) {
    return request(app.getHttpServer())
      .get('/api/content')
      .query(query ?? {});
  }

  async function catalogo(query?: object) {
    const respuesta = await getCatalogo(query);
    expect(respuesta.status).toBe(200);
    return respuesta.body as RespuestaCatalogo;
  }

  const idsDe = (items: Array<{ id: string }>) => items.map((v) => v.id);

  // ───────────────────────── ciclo de vida ─────────────────────────

  beforeAll(async () => {
    aplicarDefaultsDeEntornoDePrueba();
    m3Auth = await iniciarM3AuthDePrueba({ [OWNER_ID]: OWNER_ID });

    pool = new Pool({ connectionString: construirDatabaseUrl() });
    await esperarBaseDeDatos(pool);
    db = drizzle(pool, { schema });

    await migrate(db, {
      migrationsFolder: fileURLToPath(
        new URL('../../src/db/migrations', import.meta.url),
      ),
    });

    // Línea base ANTES de sembrar: otras suites pueden haber dejado filas.
    lineaBase = {
      borrador: await contarPorEstado('borrador'),
      listo: await contarPorEstado('listo'),
      programado: await contarPorEstado('programado'),
      publicado: await contarPorEstado('publicado'),
    };
    totalBase = ESTADOS.reduce((suma, estado) => suma + lineaBase[estado], 0);

    // Un estado por video, con created_at estrictamente creciente (1 s de salto).
    const plan: VideoStatusValue[] = ESTADOS.flatMap((estado) =>
      Array<VideoStatusValue>(SEMBRADOS_POR_ESTADO[estado]).fill(estado),
    );
    const sembrados = await db
      .insert(schema.videos)
      .values(
        plan.map((estado, i) =>
          filaDeVideo(estado, new Date(BASE_FECHA + i * 1_000)),
        ),
      )
      .returning();
    videosCreados.push(...sembrados.map((v) => v.id));
    sembradosDesc = [...sembrados].sort(
      (a, b) => b.created_at.getTime() - a.created_at.getTime(),
    );

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(((request: Request, _response: Response, next: NextFunction) => {
      request.headers.authorization ??= `Bearer ${OWNER_ID}`;
      next();
    }) as RequestHandler);
    await app.listen(0, '127.0.0.1');

    publishSpy = vi.spyOn(
      app.get(MessageBrokerService, { strict: false }),
      'publish',
    );
  });

  beforeEach(() => {
    publishSpy.mockClear();
  });

  afterAll(async () => {
    publishSpy?.mockRestore();

    if (db && videosCreados.length > 0) {
      await db
        .delete(schema.videos)
        .where(inArray(schema.videos.id, videosCreados));
    }

    const dbApp = app?.get<{ $client?: Pool }>('DATABASE_CONNECTION', {
      strict: false,
    });
    await app?.close();
    await m3Auth?.cerrar();
    await dbApp?.$client?.end();
    await pool?.end();
  });

  // ═════════════════════════════════════════════════════════════
  // 1. Lectura sin parámetros
  // ═════════════════════════════════════════════════════════════
  describe('1. Lectura por defecto · GET /api/content', () => {
    it('aplica page=1 y size=10 y ordena del más reciente al más antiguo', async () => {
      const cuerpo = await catalogo();

      expect(cuerpo.currentPage).toBe(1);
      expect(cuerpo.items).toHaveLength(
        Math.min(10, totalBase + TOTAL_SEMBRADOS),
      );
      expect(cuerpo.totalItems).toBe(totalBase + TOTAL_SEMBRADOS);
      expect(cuerpo.totalPages).toBe(
        Math.ceil((totalBase + TOTAL_SEMBRADOS) / 10),
      );
      // Los 7 sembrados (futuro lejano) encabezan la lista, en orden descendente.
      expect(idsDe(cuerpo.items.slice(0, TOTAL_SEMBRADOS))).toEqual(
        idsDe(sembradosDesc),
      );
    });

    it('cada ítem expone los campos del video con fechas en ISO 8601', async () => {
      const [primero] = (await catalogo({ size: '1' })).items;
      const esperado = sembradosDesc[0];

      expect(primero).toMatchObject({
        id: esperado.id,
        status: esperado.status,
        filename: esperado.filename,
        object_key: esperado.object_key,
        size_bytes: esperado.size_bytes,
      });
      expect(new Date(primero.created_at).toISOString()).toBe(
        primero.created_at,
      );
      expect(primero.created_at).toBe(esperado.created_at.toISOString());
    });

    it('es una lectura pura: no publica eventos ni altera el conteo', async () => {
      await catalogo();
      await catalogo({ status: 'borrador', size: '2' });

      expect(publishSpy).not.toHaveBeenCalled();
      expect(await contarPorEstado('borrador')).toBe(
        lineaBase.borrador + SEMBRADOS_POR_ESTADO.borrador,
      );
    });

    it('no choca con GET /api/content/:contentId (sigue resolviendo por id)', async () => {
      const { id } = sembradosDesc[0];

      const respuesta = await request(app.getHttpServer()).get(
        `/api/content/${id}`,
      );

      expect(respuesta.status).toBe(200);
      expect(respuesta.body.contentId).toBe(id);
    });
  });

  // ═════════════════════════════════════════════════════════════
  // 2. Filtro por estado
  // ═════════════════════════════════════════════════════════════
  describe('2. Filtro por status', () => {
    it.each(ESTADOS)(
      'status=%s devuelve solo ese estado y su total exacto',
      async (estado) => {
        const cuerpo = await catalogo({ status: estado, size: '100' });

        const sembradosDelEstado = sembradosDesc.filter(
          (v) => v.status === estado,
        );
        expect(cuerpo.totalItems).toBe(
          lineaBase[estado] + SEMBRADOS_POR_ESTADO[estado],
        );
        expect(cuerpo.items.every((v) => v.status === estado)).toBe(true);
        expect(idsDe(cuerpo.items.slice(0, sembradosDelEstado.length))).toEqual(
          idsDe(sembradosDelEstado),
        );
      },
    );

    it('combina status + page + size', async () => {
      // borrador: 3 sembrados → size=2 reparte [b2, b1] y luego [b0, ...resto].
      const borradores = sembradosDesc.filter((v) => v.status === 'borrador');

      const pagina1 = await catalogo({ status: 'borrador', size: '2' });
      const pagina2 = await catalogo({
        status: 'borrador',
        size: '2',
        page: '2',
      });

      const totalBorradores = lineaBase.borrador + 3;
      expect(pagina1.totalItems).toBe(totalBorradores);
      expect(pagina1.totalPages).toBe(Math.ceil(totalBorradores / 2));
      expect(idsDe(pagina1.items)).toEqual(idsDe(borradores.slice(0, 2)));
      expect(pagina2.currentPage).toBe(2);
      expect(pagina2.items[0].id).toBe(borradores[2].id);
      expect(pagina2.items.every((v) => v.status === 'borrador')).toBe(true);
    });

    it('el índice videos_status_idx existe físicamente en PostgreSQL tras migrar', async () => {
      const resultado = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'videos' AND indexname = 'videos_status_idx'`,
      );

      expect(resultado.rows).toEqual([{ indexname: 'videos_status_idx' }]);
    });
  });

  // ═════════════════════════════════════════════════════════════
  // 3. Paginación
  // ═════════════════════════════════════════════════════════════
  describe('3. Paginación', () => {
    it('páginas consecutivas siguen el orden, sin solaparse ni dejar huecos', async () => {
      const [p1, p2, p3] = [
        await catalogo({ size: '3', page: '1' }),
        await catalogo({ size: '3', page: '2' }),
        await catalogo({ size: '3', page: '3' }),
      ];

      expect(idsDe(p1.items)).toEqual(idsDe(sembradosDesc.slice(0, 3)));
      expect(idsDe(p2.items)).toEqual(idsDe(sembradosDesc.slice(3, 6)));
      expect(p3.items[0].id).toBe(sembradosDesc[6].id);
      expect([p1.currentPage, p2.currentPage, p3.currentPage]).toEqual([
        1, 2, 3,
      ]);
      expect(p1.totalPages).toBe(Math.ceil((totalBase + TOTAL_SEMBRADOS) / 3));
      expect(new Set([...idsDe(p1.items), ...idsDe(p2.items)]).size).toBe(6);
    });

    it('una página más allá de la última devuelve 200 con items vacíos', async () => {
      const { totalPages, totalItems } = await catalogo({ size: '5' });

      const cuerpo = await catalogo({
        size: '5',
        page: String(totalPages + 1),
      });

      expect(cuerpo.items).toEqual([]);
      expect(cuerpo.totalItems).toBe(totalItems);
      expect(cuerpo.totalPages).toBe(totalPages);
      expect(cuerpo.currentPage).toBe(totalPages + 1);
    });

    it('acepta los límites válidos: size=1 y size=100', async () => {
      const uno = await catalogo({ size: '1' });
      const cien = await catalogo({ size: '100' });

      expect(uno.items).toHaveLength(1);
      expect(cien.items.length).toBeLessThanOrEqual(100);
      expect(cien.items.length).toBe(
        Math.min(100, totalBase + TOTAL_SEMBRADOS),
      );
    });

    it('con created_at idéntico desempata por id: paginar no repite ni omite filas', async () => {
      // Un solo INSERT multi-fila comparte el mismo created_at (now() de la transacción).
      const empatados = await db
        .insert(schema.videos)
        .values(
          Array.from({ length: 4 }, () =>
            filaDeVideo('listo', new Date(BASE_FECHA_EMPATADOS)),
          ),
        )
        .returning();
      videosCreados.push(...empatados.map((v) => v.id));
      const idsEsperados = idsDe(empatados).sort().reverse();

      try {
        const paginas = [
          await catalogo({ size: '1', page: '1' }),
          await catalogo({ size: '1', page: '2' }),
          await catalogo({ size: '1', page: '3' }),
          await catalogo({ size: '1', page: '4' }),
        ];

        expect(paginas.map((p) => p.items[0].id)).toEqual(idsEsperados);
      } finally {
        // Se retiran al terminar para no alterar los totales de los demás tests.
        await db
          .delete(schema.videos)
          .where(inArray(schema.videos.id, idsDe(empatados)));
      }
    });
  });

  // ═════════════════════════════════════════════════════════════
  // 4. Parámetros inválidos → 400 Bad Request
  // ═════════════════════════════════════════════════════════════
  describe('4. Query params inválidos · 400 Bad Request', () => {
    it.each([
      {
        caso: 'status fuera del enum',
        query: { status: 'eliminado' },
        mensaje:
          /^status debe ser uno de: borrador, listo, programado, publicado$/,
      },
      {
        caso: 'status con distinta capitalización',
        query: { status: 'PUBLICADO' },
        mensaje: /^status debe ser uno de/,
      },
      {
        caso: 'status vacío',
        query: { status: '' },
        mensaje: /^status debe ser uno de/,
      },
      {
        caso: 'status repetido',
        query: { status: ['borrador', 'listo'] },
        mensaje: /^status debe ser uno de/,
      },
      {
        caso: 'page = 0',
        query: { page: '0' },
        mensaje: /^page must not be less than 1$/,
      },
      {
        caso: 'page negativo',
        query: { page: '-3' },
        mensaje: /^page must not be less than 1$/,
      },
      {
        caso: 'page no numérico',
        query: { page: 'abc' },
        mensaje: /^page must be an integer number$/,
      },
      {
        caso: 'page decimal',
        query: { page: '1.5' },
        mensaje: /^page must be an integer number$/,
      },
      {
        caso: 'page repetido',
        query: { page: ['1', '2'] },
        mensaje: /^page must be an integer number$/,
      },
      {
        caso: 'page vacío',
        query: { page: '' },
        mensaje: /^page must not be less than 1$/,
      },
      {
        caso: 'size = 0',
        query: { size: '0' },
        mensaje: /^size must not be less than 1$/,
      },
      {
        caso: 'size negativo',
        query: { size: '-5' },
        mensaje: /^size must not be less than 1$/,
      },
      {
        caso: 'size sobre el máximo (101)',
        query: { size: '101' },
        mensaje: /^size must not be greater than 100$/,
      },
      {
        caso: 'size no numérico',
        query: { size: 'muchos' },
        mensaje: /^size must be an integer number$/,
      },
      {
        caso: 'size decimal',
        query: { size: '2.5' },
        mensaje: /^size must be an integer number$/,
      },
      {
        caso: 'size vacío',
        query: { size: '' },
        mensaje: /^size must not be less than 1$/,
      },
    ])('rechaza con 400: $caso', async ({ query, mensaje }) => {
      const respuesta = await getCatalogo(query);

      expect(respuesta.status).toBe(400);
      expect(respuesta.body).toMatchObject({
        statusCode: 400,
        error: 'Bad Request',
      });
      expect(respuesta.body.message).toEqual(
        expect.arrayContaining([expect.stringMatching(mensaje)]),
      );
    });

    it('informa todos los errores a la vez cuando varios parámetros son inválidos', async () => {
      const respuesta = await getCatalogo({
        status: 'nope',
        page: '0',
        size: '101',
      });

      expect(respuesta.status).toBe(400);
      expect(respuesta.body.message).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^status debe ser uno de/),
          expect.stringMatching(/^page must not be less than 1$/),
          expect.stringMatching(/^size must not be greater than 100$/),
        ]),
      );
    });

    it('un parámetro válido junto a uno inválido sigue siendo 400', async () => {
      const respuesta = await getCatalogo({ status: 'listo', size: '0' });

      expect(respuesta.status).toBe(400);
    });

    it('ignora con 200 los query params desconocidos (whitelist)', async () => {
      const sinExtras = await catalogo();
      const conExtras = await catalogo({ orden: 'asc', foo: 'bar' });

      expect(conExtras).toEqual(sinExtras);
    });
  });
});
