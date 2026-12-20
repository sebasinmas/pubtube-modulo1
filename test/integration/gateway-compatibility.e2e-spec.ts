import '@dotenvx/dotenvx/config';
import {
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Test } from '@nestjs/testing';
import { GetBucketCorsCommand } from '@aws-sdk/client-s3';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { videos } from '../../src/db/schema.js';
import type { DrizzleDb } from '../../src/db/types.js';
import type { SessionValidator } from '../../src/infrastructure/auth/session-validator.interface.js';
import { MinioService } from '../../src/infrastructure/minio/minio.service.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PNG válido mínimo (1x1 píxel transparente) para pruebas de miniatura.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const GATEWAY_JWT_EJEMPLO =
  'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEiLCJyb2xlIjoidXNlciJ9.firma';
const GATEWAY_OWNER_ID = '77777777-7777-4777-8777-777777777777';

describe('Compatibilidad M1 ↔ Gateway M4 / M3 / PubTube-ui (Fase 7)', () => {
  let app: INestApplication;
  let db: DrizzleDb;
  let minioService: MinioService;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;
  const videosCreados: string[] = [];
  const objetosCreados: Array<{ bucket: string; key: string }> = [];

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    m3Auth = await iniciarM3AuthDePrueba({
      [GATEWAY_OWNER_ID]: GATEWAY_OWNER_ID,
      [GATEWAY_JWT_EJEMPLO.slice('Bearer '.length)]: GATEWAY_OWNER_ID,
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(((request: Request, _response: Response, next: NextFunction) => {
      request.headers.authorization ??= `Bearer ${GATEWAY_OWNER_ID}`;
      next();
    }) as RequestHandler);
    app.enableCors({
      origin: true,
      exposedHeaders: ['x-correlation-id'],
    });
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await app.init();

    db = app.get<DrizzleDb>('DATABASE_CONNECTION');
    minioService = app.get(MinioService);

    // Garantiza un catálogo inicial limpio para la prueba determinista de vacío.
    await db.delete(videos);
  }, 30_000);

  afterAll(async () => {
    for (const obj of objetosCreados) {
      await minioService.eliminarObjeto(obj.bucket, obj.key).catch(() => {});
    }
    if (db && videosCreados.length > 0) {
      await db.delete(videos).where(inArray(videos.id, videosCreados));
    }
    await app?.close();
    await m3Auth?.cerrar();
  });

  async function subirYMarcarListo(titulo: string): Promise<string> {
    const payload = randomBytes(128 * 1024);
    const correlationId = randomUUID();

    const initRes = await request(server())
      .post('/api/content/init')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', correlationId)
      .send({
        filename: `${titulo.replace(/\s+/g, '-').toLowerCase()}.mp4`,
        mimeType: 'video/mp4',
        sizeBytes: payload.length,
      })
      .expect(201);

    const { uploadSessionId } = initRes.body as { uploadSessionId: string };
    videosCreados.push(uploadSessionId);

    const partRes = await request(server())
      .get(`/api/content/${uploadSessionId}/part/1`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', correlationId)
      .expect(200);

    const { url } = partRes.body as { url: string };
    const parsedUrl = new URL(url);
    expect(parsedUrl.hostname).not.toBe('garage');

    const putRes = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(payload),
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    await request(server())
      .post(`/api/content/upload/${uploadSessionId}/complete`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', correlationId)
      .send({ parts: [{ PartNumber: 1, ETag: etag }] })
      .expect(200);

    const [videoRow] = await db
      .select()
      .from(videos)
      .where(eq(videos.id, uploadSessionId));
    if (videoRow) {
      objetosCreados.push({
        bucket: process.env.MINIO_BUCKET_CONTENT ?? 'videos',
        key: videoRow.object_key,
      });
    }

    await request(server())
      .post(`/api/content/${uploadSessionId}/thumbnail`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', correlationId)
      .attach('file', PNG_1X1, 'thumb.png')
      .expect(200);

    objetosCreados.push({
      bucket: process.env.MINIO_BUCKET_THUMBNAILS ?? 'thumbnails',
      key: `${uploadSessionId}/thumbnail.png`,
    });

    await request(server())
      .post(`/api/content/${uploadSessionId}/listo`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', correlationId)
      .send({
        title: titulo,
        description: `Descripción de ${titulo}`,
        tags: ['pubtube', 'e2e'],
        visibility: 'public',
      })
      .expect(200);

    return uploadSessionId;
  }

  it('1. Catálogo vacío devuelve estructura paginada esperada por PubTube-ui', async () => {
    const res = await request(server())
      .get('/api/content')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);

    expect(res.body).toEqual({
      items: [],
      totalItems: 0,
      totalPages: 0,
      currentPage: 1,
    });
  });

  it('7, 8, 2 y 3. Flujo multipart completo, miniatura, metadatos M3, catálogo, paginación y filtros', async () => {
    const id1 = await subirYMarcarListo('Video Uno');
    const id2 = await subirYMarcarListo('Video Dos');
    const id3 = await subirYMarcarListo('Video Tres');

    // También creamos un borrador para probar filtro por status.
    const borradorRes = await request(server())
      .post('/api/content/init')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .send({
        filename: 'solo-borrador.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      })
      .expect(201);
    const borradorId = (borradorRes.body as { uploadSessionId: string })
      .uploadSessionId;
    videosCreados.push(borradorId);

    // 2 y 3. Catálogo con contenido, paginación y filtro status=listo.
    const pagina1 = await request(server())
      .get('/api/content?page=1&size=2&status=listo')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);

    const cuerpoPag1 = pagina1.body as {
      items: Array<Record<string, unknown>>;
      totalItems: number;
      totalPages: number;
      currentPage: number;
    };
    expect(cuerpoPag1.totalItems).toBe(3);
    expect(cuerpoPag1.totalPages).toBe(2);
    expect(cuerpoPag1.currentPage).toBe(1);
    expect(cuerpoPag1.items).toHaveLength(2);
    for (const item of cuerpoPag1.items) {
      expect(item.status).toBe('listo');
      expect(typeof item.thumbnail_url).toBe('string');
      expect(String(item.thumbnail_url)).toMatch(/^https?:\/\//);
      expect(String(item.thumbnail_url)).not.toContain('://garage:');
    }

    const pagina2 = await request(server())
      .get('/api/content?page=2&size=2&status=listo')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);
    expect((pagina2.body as { items: unknown[] }).items).toHaveLength(1);

    const borradores = await request(server())
      .get('/api/content?page=1&size=10&status=borrador')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);
    expect(
      (borradores.body as { items: Array<{ id: string }> }).items.some(
        (i) => i.id === borradorId,
      ),
    ).toBe(true);

    // 8. Edición y recuperación de metadatos (incluyendo llamada interna de M3 sin Authorization).
    await request(server())
      .put(`/api/content/${id1}/metadata`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .send({
        title: 'Video Uno Editado',
        description: 'Versión 2',
        tags: ['pubtube', 'v2'],
        visibility: 'unlisted',
      })
      .expect(200);

    const metaM3 = await request(server())
      .get(`/api/content/${id1}/metadata`)
      .set('X-Correlation-Id', randomUUID())
      .expect(200);
    expect(metaM3.body).toMatchObject({
      status: 200,
      contentId: id1,
      metadata: {
        version: 2,
        title: 'Video Uno Editado',
        description: 'Versión 2',
        tags: ['pubtube', 'v2'],
        visibility: 'unlisted',
      },
    });

    const version1 = await request(server())
      .get(`/api/content/${id1}/metadata/versions/1`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);
    expect(
      (version1.body as { metadata: { version: number; title: string } })
        .metadata,
    ).toMatchObject({
      version: 1,
      title: 'Video Uno',
    });

    const historial = await request(server())
      .get(`/api/content/${id1}/history`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);
    expect(
      (historial.body as { history: Array<{ version: number }> }).history.map(
        (h) => h.version,
      ),
    ).toEqual([2, 1]);

    const detalle = await request(server())
      .get(`/api/content/${id2}`)
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .expect(200);
    expect(detalle.body).toMatchObject({
      status: 200,
      contentId: id2,
      metadata: { version: 1, title: 'Video Dos' },
    });
    expect(id3).toMatch(UUID_REGEX);
  });

  it('4. Parámetros inválidos responden 400 Bad Request y nunca 500', async () => {
    await request(server()).get('/api/content?page=0').expect(400);
    await request(server()).get('/api/content?size=101').expect(400);
    await request(server()).get('/api/content?status=invalido').expect(400);

    await request(server()).get('/api/content/no-es-uuid').expect(400);
    await request(server()).get('/api/content/no-es-uuid/metadata').expect(400);
    await request(server()).get('/api/content/no-es-uuid/history').expect(400);
    await request(server())
      .put('/api/content/no-es-uuid/metadata')
      .send({ title: 'T', visibility: 'public' })
      .expect(400);
    await request(server())
      .post('/api/content/no-es-uuid/listo')
      .send({ title: 'T', visibility: 'public' })
      .expect(400);
    await request(server())
      .get('/api/content/no-es-uuid/metadata/versions/1')
      .expect(400);
    await request(server())
      .post('/api/content/no-es-uuid/thumbnail')
      .attach('file', PNG_1X1, 'thumb.png')
      .expect(400);
    await request(server()).get('/api/content/no-es-uuid/part/1').expect(400);
    await request(server())
      .get('/api/content/upload/no-es-uuid/status')
      .expect(400);
    await request(server())
      .post('/api/content/upload/no-es-uuid/complete')
      .send({ parts: [{ PartNumber: 1, ETag: '"a"' }] })
      .expect(400);
  });

  it('5 y 6. Consulta tipo Gateway autenticado, CORS y propagación de x-correlation-id', async () => {
    const corrId = randomUUID();
    const resConCorr = await request(server())
      .get('/api/content')
      .set('Origin', 'http://localhost:5173')
      .set('Authorization', GATEWAY_JWT_EJEMPLO)
      .set('X-Correlation-Id', corrId)
      .expect(200);

    expect(resConCorr.headers['x-correlation-id']).toBe(corrId);
    expect(resConCorr.headers['access-control-expose-headers']).toContain(
      'x-correlation-id',
    );

    const resSinCorr = await request(server())
      .get('/api/content/health')
      .expect(200);
    expect(resSinCorr.headers['x-correlation-id']).toMatch(UUID_REGEX);
  });

  it('9. Control de acceso por SessionValidator e inmunidad ante headers de usuario arbitrarios', async () => {
    let permitir = true;
    const validador: SessionValidator = {
      validar: () => {
        if (!permitir) {
          return Promise.reject(
            new UnauthorizedException({
              statusCode: 401,
              error: 'UNAUTHORIZED',
              message: 'Sesión inválida o no autorizada',
            }),
          );
        }
        return Promise.resolve(true);
      },
      obtenerIdentidad: () =>
        Promise.resolve({ sub: 'usuario-gateway-prueba' }),
    };

    const mod = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider('SESSION_VALIDATOR')
      .useValue(validador)
      .compile();

    const testApp = mod.createNestApplication();
    testApp.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true }),
    );
    await testApp.init();

    try {
      const testServer = testApp.getHttpServer() as Parameters<
        typeof request
      >[0];

      // Permitido con sesión válida; x-user-id arbitrario no altera la respuesta ni expone PII.
      const resPermitido = await request(testServer)
        .get('/api/content')
        .set('x-user-id', 'usuario-suplantado')
        .expect(200);
      expect(resPermitido.body).toHaveProperty('items');
      const cuerpoTexto = JSON.stringify(resPermitido.body);
      expect(cuerpoTexto).not.toContain('usuario-suplantado');

      // Denegado cuando el validador de sesión rechaza la operación protegida.
      permitir = false;
      const resDenegado = await request(testServer)
        .post('/api/content/init')
        .send({
          filename: 'denegado.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 1024,
        })
        .expect(401);
      expect(resDenegado.body).toMatchObject({
        statusCode: 401,
        error: 'UNAUTHORIZED',
      });
    } finally {
      await testApp.close();
    }
  });

  it('10. Verifica disponibilidad de PostgreSQL, endpoint /health y buckets/CORS en Garage', async () => {
    const pgCheck = await db.execute(sql`SELECT 1 AS ok`);
    expect(pgCheck.rows[0]).toMatchObject({ ok: 1 });

    const health = await request(server())
      .get('/api/content/health')
      .expect(200);
    expect(health.body).toMatchObject({
      status: 'ok',
      service: 'pubtube-modulo1',
    });

    const contentBucket = process.env.MINIO_BUCKET_CONTENT ?? 'videos';
    const thumbBucket = process.env.MINIO_BUCKET_THUMBNAILS ?? 'thumbnails';

    const contentCors = await minioService.client.send(
      new GetBucketCorsCommand({ Bucket: contentBucket }),
    );
    expect(contentCors.CORSRules?.length).toBeGreaterThan(0);

    const thumbCors = await minioService.client.send(
      new GetBucketCorsCommand({ Bucket: thumbBucket }),
    );
    expect(thumbCors.CORSRules?.length).toBeGreaterThan(0);
  });
});
