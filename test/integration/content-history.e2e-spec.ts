import '@dotenvx/dotenvx/config';

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { asc, eq, inArray } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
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
import * as schema from '../../src/db/schema.js';
import type { VideoStatusValue } from '../../src/db/schema.js';
import { MessageBrokerService } from '../../src/infrastructure/messaging/message-broker.service.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

/**
 * US-A2.5 · API de Consulta de Historial y Estado Actual — pruebas E2E.
 *
 * Levanta la AppModule REAL (sin mocks) contra PostgreSQL real de
 * `docker-compose.test.yml` (puerto 5434 en tmpfs). Verifica lectura del estado
 * presente del video (`videos.status`), historial inmutable ordenado por
 * `version DESC` en `metadata_versions`, contrato de error 404
 * (`CONTENT_NOT_FOUND`), validación UUID (400) y ausencia de efectos
 * secundarios.
 */

const ESTADOS_EDITORIALES: VideoStatusValue[] = [
  'borrador',
  'listo',
  'programado',
  'publicado',
];
const OWNER_ID = '44444444-4444-4444-8444-444444444444';

type Visibilidad = 'public' | 'private' | 'unlisted';

interface MetadataPayload {
  title: string;
  description?: string;
  tags?: string[];
  visibility: Visibilidad;
}

interface VersionHistorialRespuesta {
  id: string;
  version: number;
  title: string;
  description: string | null;
  tags: string[] | null;
  visibility: Visibilidad;
  createdAt: string;
}

interface HistorialRespuesta {
  contentId: string;
  status: VideoStatusValue;
  currentMetadata: VersionHistorialRespuesta | null;
  history: VersionHistorialRespuesta[];
}

const METADATA_V1: MetadataPayload = {
  title: 'Clase 1: Arquitectura de Microservicios',
  description: 'Borrador inicial de la descripción',
  tags: ['arquitectura', 'backend'],
  visibility: 'private',
};

const METADATA_V2: MetadataPayload = {
  title: 'Clase 1: Arquitectura de Microservicios (revisión)',
  description: 'Descripción revisada con ejemplos de PubTube',
  tags: ['arquitectura', 'backend', 'nestjs'],
  visibility: 'unlisted',
};

const METADATA_V3: MetadataPayload = {
  title: 'Clase 1: Arquitectura de Microservicios — Edición final',
  description: 'Versión definitiva para publicación en YouTube',
  tags: ['arquitectura', 'nestjs', 'pubtube'],
  visibility: 'public',
};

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

describe('US-A2.5 · Consulta de Historial y Estado Actual (E2E con PostgreSQL real)', () => {
  let app: INestApplication;
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;
  let publishSpy: MockInstance<MessageBrokerService['publish']>;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;

  const videosCreados: string[] = [];

  async function crearVideoConEstado(status: VideoStatusValue = 'borrador') {
    const sufijo = randomUUID();
    const [video] = await db
      .insert(schema.videos)
      .values({
        status,
        filename: `history-${sufijo}.mp4`,
        object_key: `e2e-history/${sufijo}.mp4`,
        minio_upload_id: `upload-${sufijo}`,
        size_bytes: 2_097_152,
        owner_id: OWNER_ID,
        ...(status === 'programado'
          ? { scheduled_at: new Date(Date.now() + 3_600_000) }
          : {}),
        ...(status === 'publicado'
          ? { youtube_url: `https://youtube.test/watch?v=${sufijo}` }
          : {}),
      })
      .returning();
    videosCreados.push(video.id);
    return video;
  }

  function putMetadata(contentId: string, body: MetadataPayload) {
    return request(app.getHttpServer())
      .put(`/api/content/${contentId}/metadata`)
      .send(body);
  }

  function getHistorial(contentId: string, correlationId?: string) {
    const peticion = request(app.getHttpServer()).get(
      `/api/content/${contentId}/history`,
    );
    return correlationId
      ? peticion.set('x-correlation-id', correlationId)
      : peticion;
  }

  function obtenerVersionesEnBd(videoId: string) {
    return db
      .select()
      .from(schema.metadataVersions)
      .where(eq(schema.metadataVersions.videoId, videoId))
      .orderBy(asc(schema.metadataVersions.version));
  }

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

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(((request: Request, _response: Response, next: NextFunction) => {
      request.headers.authorization ??= `Bearer ${OWNER_ID}`;
      next();
    }) as RequestHandler);
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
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
    await dbApp?.$client?.end();
    await pool?.end();
    await m3Auth?.cerrar();
  });

  // ═════════════════════════════════════════════════════════════
  // 1. Estado inicial e historial vacío
  // ═════════════════════════════════════════════════════════════
  describe('1. Estado inicial sin metadatos · GET /api/content/:id/history', () => {
    it('devuelve 200 con status "borrador", currentMetadata null e history vacío', async () => {
      const video = await crearVideoConEstado('borrador');

      const respuesta = await getHistorial(video.id);

      expect(respuesta.status).toBe(200);
      expect(respuesta.body as HistorialRespuesta).toEqual({
        contentId: video.id,
        status: 'borrador',
        currentMetadata: null,
        history: [],
      });
    });
  });

  // ═════════════════════════════════════════════════════════════
  // 2. Historial inmutable ordenado descendentemente
  // ═════════════════════════════════════════════════════════════
  describe('2. Historial inmutable ordenado por version DESC', () => {
    it('devuelve status "listo", currentMetadata vigente y lista inmutable [3, 2, 1]', async () => {
      const video = await crearVideoConEstado('borrador');
      await putMetadata(video.id, METADATA_V1).expect(200);
      await putMetadata(video.id, METADATA_V2).expect(200);
      await putMetadata(video.id, METADATA_V3).expect(200);
      const [filaV1, filaV2, filaV3] = await obtenerVersionesEnBd(video.id);

      const respuesta = await getHistorial(video.id);

      expect(respuesta.status).toBe(200);
      const cuerpo = respuesta.body as HistorialRespuesta;

      expect(cuerpo.contentId).toBe(video.id);
      expect(cuerpo.status).toBe('listo');
      expect(cuerpo.currentMetadata).toMatchObject({
        id: filaV3.id,
        version: 3,
        title: METADATA_V3.title,
        description: METADATA_V3.description,
        tags: METADATA_V3.tags,
        visibility: METADATA_V3.visibility,
      });

      expect(cuerpo.history).toHaveLength(3);
      expect(cuerpo.history.map((v) => v.version)).toEqual([3, 2, 1]);
      expect(cuerpo.history[0]).toEqual(cuerpo.currentMetadata);

      expect(cuerpo.history[1]).toMatchObject({
        id: filaV2.id,
        version: 2,
        title: METADATA_V2.title,
        description: METADATA_V2.description,
        tags: METADATA_V2.tags,
        visibility: METADATA_V2.visibility,
      });
      expect(cuerpo.history[2]).toMatchObject({
        id: filaV1.id,
        version: 1,
        title: METADATA_V1.title,
        description: METADATA_V1.description,
        tags: METADATA_V1.tags,
        visibility: METADATA_V1.visibility,
      });

      for (const version of cuerpo.history) {
        expect(new Date(version.createdAt).toISOString()).toBe(
          version.createdAt,
        );
      }
    });

    it('conserva description y tags como null cuando no se enviaron en esa versión', async () => {
      const video = await crearVideoConEstado('borrador');
      await putMetadata(video.id, {
        title: 'Solo título y visibilidad',
        visibility: 'private',
      }).expect(200);

      const respuesta = await getHistorial(video.id);

      expect(respuesta.status).toBe(200);
      const cuerpo = respuesta.body as HistorialRespuesta;
      expect(cuerpo.currentMetadata).toMatchObject({
        version: 1,
        title: 'Solo título y visibilidad',
        description: null,
        tags: null,
        visibility: 'private',
      });
      expect(cuerpo.history).toHaveLength(1);
    });
  });

  // ═════════════════════════════════════════════════════════════
  // 3. Reflejo fiel de todos los estados editoriales
  // ═════════════════════════════════════════════════════════════
  describe('3. Estado actual del video (máquina de estados)', () => {
    it.each(ESTADOS_EDITORIALES)(
      'refleja correctamente status="%s" desde PostgreSQL',
      async (estado) => {
        const video = await crearVideoConEstado(estado);

        const respuesta = await getHistorial(video.id);

        expect(respuesta.status).toBe(200);
        expect((respuesta.body as HistorialRespuesta).status).toBe(estado);
      },
    );
  });

  // ═════════════════════════════════════════════════════════════
  // 4. Manejo de errores (404 y 400)
  // ═════════════════════════════════════════════════════════════
  describe('4. Manejo de errores · 404 CONTENT_NOT_FOUND y 400 UUID inválido', () => {
    it('devuelve 404 Not Found con código CONTENT_NOT_FOUND cuando el contentId no existe', async () => {
      const idInexistente = randomUUID();

      const respuesta = await getHistorial(idInexistente);

      expect(respuesta.status).toBe(404);
      expect(respuesta.body).toMatchObject({
        statusCode: 404,
        error: 'CONTENT_NOT_FOUND',
        message: expect.any(String),
      });
    });

    it.each(['no-es-un-uuid', '12345', 'abc-def'])(
      'devuelve 400 Bad Request (no 500) cuando contentId="%s" no es un UUID válido',
      async (idInvalido) => {
        const respuesta = await getHistorial(idInvalido);

        expect(respuesta.status).toBe(400);
        expect(respuesta.body).toMatchObject({
          statusCode: 400,
          error: 'Bad Request',
        });
      },
    );
  });

  // ═════════════════════════════════════════════════════════════
  // 5. Lectura pura, trazabilidad y no-regresión
  // ═════════════════════════════════════════════════════════════
  describe('5. Lectura pura, x-correlation-id y compatibilidad de contratos', () => {
    it('no publica eventos de dominio, acepta x-correlation-id y no muta la base de datos', async () => {
      const video = await crearVideoConEstado('borrador');
      await putMetadata(video.id, METADATA_V1).expect(200);
      publishSpy.mockClear();

      const correlationId = randomUUID();
      const respuesta = await getHistorial(video.id, correlationId);

      expect(respuesta.status).toBe(200);
      expect(publishSpy).not.toHaveBeenCalled();
      expect(await obtenerVersionesEnBd(video.id)).toHaveLength(1);
    });

    it('mantiene intacto el contrato existente de GET /api/content/:id', async () => {
      const video = await crearVideoConEstado('borrador');
      await putMetadata(video.id, METADATA_V1).expect(200);

      const respuestaLegacy = await request(app.getHttpServer()).get(
        `/api/content/${video.id}`,
      );

      expect(respuestaLegacy.status).toBe(200);
      expect(respuestaLegacy.body).toMatchObject({
        status: 200,
        contentId: video.id,
        metadata: { version: 1, title: METADATA_V1.title },
      });
      expect(respuestaLegacy.body.historial).toHaveLength(1);
    });
  });
});
