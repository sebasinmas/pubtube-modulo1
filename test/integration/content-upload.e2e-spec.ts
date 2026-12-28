import '@dotenvx/dotenvx/config';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { eq } from 'drizzle-orm';
import { AppModule } from '../../src/app.module.js';
import { videos } from '../../src/db/schema.js';
import type { DrizzleDb } from '../../src/db/types.js';
import { escucharEventos, type Escucha } from './helpers/eventos.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

/*
  Integración real de US-A1: sin mocks. Levanta la app de Nest completa
  contra el PostgreSQL y MinIO reales definidos por las variables de
  entorno del proceso.

  Correr dentro de la red de Docker:
    docker compose up -d --wait
    pnpm test:integration

  Usa un buffer en memoria, no depende de YouTube ni de la red externa.
 */

describe('POST /api/content — flujo real de subida (US-A1)', () => {
  const OWNER_ID = '11111111-1111-4111-8111-111111111111';
  let app: INestApplication;
  let db: DrizzleDb;
  let escucha: Escucha;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;

  beforeAll(async () => {
    m3Auth = await iniciarM3AuthDePrueba({ [OWNER_ID]: OWNER_ID });
    escucha = await escucharEventos();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.use(((request: Request, _response: Response, next: NextFunction) => {
      request.headers.authorization ??= `Bearer ${OWNER_ID}`;
      next();
    }) as RequestHandler);
    await app.init();

    db = app.get('DATABASE_CONNECTION');
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await escucha?.cerrar();
    await m3Auth?.cerrar();
  });

  it('sube un archivo de 1MB, lo persiste en "borrador" y publica m1.video.uploaded en RabbitMQ con el envelope completo', async () => {
    // Bytes aleatorios: con el índice único de checksum (US-A5) un contenido
    // fijo daría 409 al re-ejecutar la suite contra la misma base.
    const contenidoFalso = randomBytes(1024 * 1024);
    const checksumEsperado = createHash('sha256')
      .update(contenidoFalso)
      .digest('hex');
    const correlationId = randomUUID();

    const initRes = await request(app.getHttpServer())
      .post('/api/content/init')
      .set('x-correlation-id', correlationId)
      .send({
        filename: 'integration-test.mp4',
        mimeType: 'video/mp4',
        sizeBytes: contenidoFalso.length,
      })
      .expect(201);

    const { uploadSessionId } = initRes.body;
    expect(uploadSessionId).toBeTruthy();

    const urlRes = await request(app.getHttpServer())
      .get(`/api/content/${uploadSessionId}/part/1`)
      .expect(200);

    const putRes = await fetch(urlRes.body.url, {
      method: 'PUT',
      body: new Uint8Array(contenidoFalso),
    });
    expect(putRes.status).toBe(200);
    const etag = putRes.headers.get('etag');
    expect(etag).toBeTruthy();

    const completeRes = await request(app.getHttpServer())
      .post(`/api/content/upload/${uploadSessionId}/complete`)
      .set('x-correlation-id', correlationId)
      .send({ parts: [{ PartNumber: 1, ETag: etag }] })
      .expect(200);

    expect(completeRes.body.contentId).toBe(uploadSessionId);
    expect(completeRes.body.checksumSha256).toBe(checksumEsperado);

    const [{ routingKey, properties, envelope }] =
      await escucha.esperar(uploadSessionId);
    expect(routingKey).toBe('m1.video.uploaded');
    expect(properties).toMatchObject({
      messageId: envelope.id,
      correlationId,
      deliveryMode: 2,
      contentType: 'application/json',
      contentEncoding: 'utf-8',
      type: 'm1.video.uploaded',
      appId: 'module-1',
    });
    expect(envelope).toMatchObject({
      type: 'm1.video.uploaded',
      version: 2,
      correlationId,
      causationId: null,
      source: 'module-1',
      payload: {
        contentId: uploadSessionId,
        ownerId: OWNER_ID,
        checksum: checksumEsperado,
        storageUrl: `s3://${process.env.MINIO_BUCKET_CONTENT ?? 'videos'}/${uploadSessionId}/integration-test.mp4`,
        sizeBytes: contenidoFalso.length,
      },
    });
    expect(envelope.id).toBeTruthy();
    expect(envelope.causationId).toBeNull();
    expect(envelope.timestamp).toBeTruthy();
    expect(envelope.payload).not.toHaveProperty('sessionId');
    expect(envelope.payload).not.toHaveProperty('checksumSha256');

    const [row] = await db
      .select()
      .from(videos)
      .where(eq(videos.id, uploadSessionId));

    expect(row).toBeTruthy();
    expect(row.status).toBe('borrador');
    expect(row.owner_id).toBe(OWNER_ID);
    expect(row.size_bytes).toBe(contenidoFalso.length);
    expect(row.checksum_sha256).toBe(checksumEsperado);
  }, 30_000);

  it('rechaza un mimeType no soportado con 415', async () => {
    await request(app.getHttpServer())
      .post('/api/content/init')
      .send({
        filename: 'clip.avi',
        mimeType: 'video/x-msvideo',
        sizeBytes: 1024,
      })
      .expect(415);
  });

  it('rechaza un archivo que excede el tamaño máximo con 413', async () => {
    const maxBytes = Number(
      process.env.MAX_UPLOAD_SIZE_BYTES ?? 2 * 1024 * 1024 * 1024,
    );

    await request(app.getHttpServer())
      .post('/api/content/init')
      .send({
        filename: 'video-enorme.mp4',
        mimeType: 'video/mp4',
        sizeBytes: maxBytes + 1,
      })
      .expect(413);
  });
});
