import '@dotenvx/dotenvx/config';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { metadataVersions, outboxEvents, videos } from '../../src/db/schema.js';
import type { DrizzleDb } from '../../src/db/types.js';
import { MinioService } from '../../src/infrastructure/minio/minio.service.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

const OWNER_A = '11111111-1111-4111-8111-111111111111';
const OWNER_B = '22222222-2222-4222-8222-222222222222';
const TOKEN_A = 'Bearer gateway-cuenta-a';
const TOKEN_B = 'Bearer gateway-cuenta-b';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('Issue #41 · autorización por propietario (E2E PostgreSQL)', () => {
  let app: INestApplication;
  let db: DrizzleDb;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;
  const idsVideos: string[] = [];
  const idsEventos: string[] = [];
  const storage = {
    createMultipartUpload: vi.fn().mockResolvedValue('multipart-e2e-owner'),
    getPresignedUrl: vi.fn().mockResolvedValue('https://storage.test/parte'),
    abortarMultipartUpload: vi.fn().mockResolvedValue(undefined),
    subirObjeto: vi.fn().mockResolvedValue(undefined),
    obtenerMetadatosObjeto: vi
      .fn()
      .mockResolvedValue({ sizeBytes: 1024, contentType: 'video/mp4' }),
    obtenerUrlLecturaInterna: vi
      .fn()
      .mockImplementation(
        (_bucket: string, key: string) =>
          `http://garage:3900/videos/${key}?X-Amz-Signature=test`,
      ),
    obtenerStorageUrl: vi
      .fn()
      .mockImplementation(
        (bucket: string, key: string) => `s3://${bucket}/${key}`,
      ),
    eliminarObjeto: vi.fn().mockResolvedValue(undefined),
  };

  const servidor = () => app.getHttpServer() as Parameters<typeof request>[0];
  const comoA = (peticion: request.Test) =>
    peticion.set('Authorization', TOKEN_A);
  const comoB = (peticion: request.Test) =>
    peticion.set('Authorization', TOKEN_B);

  async function crearVideo(
    ownerId: string,
    visibility: 'public' | 'private' | 'unlisted',
    title: string,
    createdAt: Date = new Date(),
    checksumSha256?: string,
  ) {
    const id = randomUUID();
    const [video] = await db
      .insert(videos)
      .values({
        id,
        status: 'listo',
        filename: `${id}.mp4`,
        object_key: `${id}/${id}.mp4`,
        minio_upload_id: `e2e-${id}`,
        size_bytes: 1024,
        owner_id: ownerId,
        created_at: createdAt,
        ...(checksumSha256 ? { checksum_sha256: checksumSha256 } : {}),
      })
      .returning();
    await db.insert(metadataVersions).values({
      videoId: id,
      version: 1,
      title,
      visibility,
    });
    idsVideos.push(video.id);
    return video;
  }

  beforeAll(async () => {
    m3Auth = await iniciarM3AuthDePrueba({
      'gateway-cuenta-a': OWNER_A,
      'gateway-cuenta-b': OWNER_B,
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(MinioService)
      .useValue(storage)
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();

    db = app.get<DrizzleDb>('DATABASE_CONNECTION');
  }, 30_000);

  afterAll(async () => {
    if (db && idsVideos.length > 0) {
      await db.delete(videos).where(inArray(videos.id, idsVideos));
    }
    if (db && idsEventos.length > 0) {
      await db.delete(outboxEvents).where(inArray(outboxEvents.id, idsEventos));
    }
    await app?.close();
    await m3Auth?.cerrar();
  });

  it('rechaza identidad ausente y deja pasar solo el sub instalado por el Gateway', async () => {
    await request(servidor()).get('/api/content').expect(401);
    await request(servidor())
      .get('/api/content')
      .set('x-user-id', OWNER_A)
      .expect(401);
    await request(servidor())
      .post('/api/content/init')
      .send({
        filename: 'sin-identidad.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 10,
      })
      .expect(401);

    const video = await crearVideo(OWNER_A, 'private', 'Video privado A');
    const respuesta = await comoB(
      request(servidor()).get(`/api/content/${video.id}/metadata`),
    ).then((result) => result);
    expect(respuesta.status).toBe(404);
    expect(respuesta.body.error).toBe('CONTENT_NOT_FOUND');
    await comoB(
      request(servidor()).get(`/api/content/${video.id}/download-url`),
    ).expect(404);
  });

  it('A lee y edita su video; B no lo ve, no lo modifica y recibe 404 idéntico al inexistente', async () => {
    const privado = await crearVideo(OWNER_A, 'private', 'Título original A');
    const inexistente = randomUUID();

    const catalogoA = await comoA(
      request(servidor()).get('/api/content'),
    ).expect(200);
    expect(
      (catalogoA.body as { items: Array<{ id: string }> }).items.some(
        (item) => item.id === privado.id,
      ),
    ).toBe(true);
    await comoA(
      request(servidor()).get(`/api/content/${privado.id}/metadata`),
    ).expect(200);
    const descargaPropietario = await comoA(
      request(servidor()).get(`/api/content/${privado.id}/download-url`),
    ).expect(200);
    expect(descargaPropietario.body).toMatchObject({
      url: expect.stringMatching(/^http:\/\/garage:3900\//),
      expiresIn: 3600,
      contentType: 'video/mp4',
      sizeBytes: 1024,
    });
    await comoA(
      request(servidor()).get(`/api/content/${privado.id}/history`),
    ).expect(200);
    await comoA(
      request(servidor()).get(`/api/content/${privado.id}/metadata/versions/1`),
    ).expect(200);
    await comoA(request(servidor()).get(`/api/content/${privado.id}`)).expect(
      200,
    );

    const privadoB = await comoB(
      request(servidor()).get(`/api/content/${privado.id}/metadata`),
    );
    const inexistenteB = await comoB(
      request(servidor()).get(`/api/content/${inexistente}/metadata`),
    );
    expect(privadoB.status).toBe(404);
    expect(privadoB.body).toEqual(inexistenteB.body);
    await comoB(
      request(servidor()).get(`/api/content/${privado.id}/download-url`),
    ).expect(404);

    const catalogoB = await comoB(
      request(servidor()).get('/api/content'),
    ).expect(200);
    const filasB = catalogoB.body as {
      items: Array<{ id: string }>;
      totalItems: number;
    };
    expect(filasB.items.some((item) => item.id === privado.id)).toBe(false);

    const denegada = await comoB(
      request(servidor())
        .put(`/api/content/${privado.id}/metadata`)
        .send({ title: 'Intento B', visibility: 'public' }),
    );
    expect(denegada.status).toBe(404);
    expect(denegada.body).toEqual(privadoB.body);
    await comoB(
      request(servidor()).get(`/api/content/${privado.id}/history`),
    ).expect(404);
    await comoB(request(servidor()).get(`/api/content/${privado.id}`)).expect(
      404,
    );
    await comoB(
      request(servidor()).get(`/api/content/${privado.id}/metadata/versions/1`),
    ).expect(404);
    await comoB(
      request(servidor())
        .post(`/api/content/${privado.id}/listo`)
        .send({ title: 'Intento B', visibility: 'public' }),
    ).expect(404);
    await comoB(
      request(servidor())
        .post(`/api/content/${privado.id}/thumbnail`)
        .attach('file', PNG_1X1, 'thumb.png'),
    ).expect(404);
    await comoA(
      request(servidor())
        .post(`/api/content/${privado.id}/thumbnail`)
        .attach('file', PNG_1X1, 'thumb.png'),
    ).expect(200);

    const versionesSinCambios = await db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, privado.id));
    expect(versionesSinCambios).toHaveLength(1);
    expect(versionesSinCambios[0]).toMatchObject({
      version: 1,
      title: 'Título original A',
      visibility: 'private',
    });

    await comoA(
      request(servidor())
        .put(`/api/content/${privado.id}/metadata`)
        .send({ title: 'Título actualizado por A', visibility: 'private' }),
    ).expect(200);
    const versionesA = await db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, privado.id));
    expect(
      versionesA.map(({ version, title }) => ({ version, title })),
    ).toEqual([
      { version: 1, title: 'Título original A' },
      { version: 2, title: 'Título actualizado por A' },
    ]);

    const eventos = await db.select().from(outboxEvents);
    idsEventos.push(
      ...eventos
        .filter(
          (evento) =>
            (evento.envelope.payload as { contentId?: string }).contentId ===
            privado.id,
        )
        .map((evento) => evento.id),
    );
  });

  it('public se lista y public/unlisted se leen por ID; historial y revisiones son solo del propietario', async () => {
    const ahora = new Date();
    const publico = await crearVideo(OWNER_A, 'public', 'Público A', ahora);
    const noListado = await crearVideo(
      OWNER_A,
      'unlisted',
      'Compartido A',
      new Date(ahora.getTime() + 1_000),
    );
    const privado = await crearVideo(
      OWNER_A,
      'private',
      'Privado A',
      new Date(ahora.getTime() + 2_000),
    );

    const catalogoB = await comoB(
      request(servidor()).get('/api/content?page=1&size=1'),
    ).expect(200);
    const idsB = (catalogoB.body as { items: Array<{ id: string }> }).items.map(
      (item) => item.id,
    );
    expect(idsB).toEqual([publico.id]);
    expect((catalogoB.body as { totalItems: number }).totalItems).toBe(1);
    expect(idsB).not.toContain(noListado.id);
    expect(idsB).not.toContain(privado.id);

    await comoB(
      request(servidor()).get(`/api/content/${publico.id}/metadata`),
    ).expect(200);
    await comoB(
      request(servidor()).get(`/api/content/${publico.id}/download-url`),
    ).expect(200);
    await comoB(
      request(servidor()).get(`/api/content/${noListado.id}/metadata`),
    ).expect(200);
    await comoB(
      request(servidor()).get(`/api/content/${noListado.id}/download-url`),
    ).expect(200);
    await comoB(
      request(servidor()).get(`/api/content/${privado.id}/metadata`),
    ).expect(404);
    await comoB(
      request(servidor()).get(`/api/content/${privado.id}/download-url`),
    ).expect(404);
    await comoB(
      request(servidor()).get(`/api/content/${publico.id}/history`),
    ).expect(404);
  });

  it('asigna la sesión de subida a A y bloquea a B en URL de parte, estado y completion', async () => {
    const inicio = await comoA(request(servidor()).post('/api/content/init'))
      .send({
        filename: 'propietario-a.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      })
      .expect(201);
    const sessionId = (inicio.body as { uploadSessionId: string })
      .uploadSessionId;
    idsVideos.push(sessionId);

    const [sesion] = await db
      .select()
      .from(videos)
      .where(eq(videos.id, sessionId));
    expect(sesion.owner_id).toBe(OWNER_A);

    await comoA(
      request(servidor()).get(`/api/content/${sessionId}/part/1`),
    ).expect(200);
    const privadaB = await comoB(
      request(servidor()).get(`/api/content/${sessionId}/part/1`),
    );
    const inexistenteB = await comoB(
      request(servidor()).get(`/api/content/${randomUUID()}/part/1`),
    );
    expect(privadaB.status).toBe(404);
    expect(privadaB.body).toEqual(inexistenteB.body);
    await comoB(
      request(servidor()).get(`/api/content/upload/${sessionId}/status`),
    ).expect(404);
    await comoB(
      request(servidor())
        .post(`/api/content/upload/${sessionId}/complete`)
        .send({ parts: [{ PartNumber: 1, ETag: '"etag"' }] }),
    ).expect(404);
  });

  it('no revela a B el ID privado que ya tiene el checksum duplicado', async () => {
    const checksum = 'c'.repeat(64);
    await crearVideo(
      OWNER_A,
      'private',
      'Video con checksum privado',
      new Date(),
      checksum,
    );
    storage.createMultipartUpload.mockClear();

    const respuesta = await comoB(request(servidor()).post('/api/content/init'))
      .send({
        filename: 'duplicado.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
        checksum,
      })
      .expect(409);

    expect(respuesta.body).toMatchObject({ error: 'DUPLICATE_CONTENT' });
    expect(respuesta.body).not.toHaveProperty('existingContentId');
    expect(storage.createMultipartUpload).not.toHaveBeenCalled();
  });
});
