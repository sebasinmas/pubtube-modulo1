/*
  Fiabilidad de la publicación contra RabbitMQ y PostgreSQL reales. La API se
  conecta a través de un proxy TCP que el test puede cortar para simular la
  caída del broker.
*/
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createServer, connect, type Server, type Socket } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { metadataVersions, outboxEvents, videos } from '../../src/db/schema.js';
import type { DrizzleDb } from '../../src/db/types.js';
import { OutboxRepository } from '../../src/infrastructure/messaging/outbox.repository.js';
import { construirRabbitmqConfig } from '../../src/infrastructure/messaging/rabbitmq.config.js';
import { RabbitmqPublisher } from '../../src/infrastructure/messaging/rabbitmq.publisher.js';
import {
  escucharEventos,
  esperarHasta,
  eventosDelOutbox,
  type Escucha,
} from './helpers/eventos.js';
import { iniciarM3AuthDePrueba } from './helpers/m3-auth.js';

class ProxyTcp {
  private servidor?: Server;
  private readonly sockets = new Set<Socket>();
  puerto = 0;

  constructor(
    private readonly host: string,
    private readonly puertoDestino: number,
  ) {}

  async levantar(): Promise<void> {
    this.servidor = createServer((cliente) => {
      const broker = connect(this.puertoDestino, this.host);
      for (const socket of [cliente, broker]) {
        this.sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => this.sockets.delete(socket));
      }
      cliente.pipe(broker).pipe(cliente);
    });
    await new Promise<void>((resolve) =>
      this.servidor!.listen(this.puerto, '127.0.0.1', resolve),
    );
    this.puerto = (this.servidor.address() as { port: number }).port;
  }

  async cortar(): Promise<void> {
    const cerrado = new Promise((resolve) => this.servidor?.close(resolve));
    for (const socket of this.sockets) socket.destroy();
    await cerrado;
    this.servidor = undefined;
  }
}

describe('Outbox y RabbitMQ: caída del broker y atomicidad', () => {
  const OWNER_ID = '66666666-6666-4666-8666-666666666666';
  let app: INestApplication;
  let db: DrizzleDb;
  let proxy: ProxyTcp;
  let escucha: Escucha | undefined;
  let m3Auth: Awaited<ReturnType<typeof iniciarM3AuthDePrueba>> | undefined;
  const videosCreados: string[] = [];

  const publisher = () => app.get(RabbitmqPublisher, { strict: false });

  async function crearVideo(): Promise<string> {
    const id = randomUUID();
    await db.insert(videos).values({
      id,
      filename: `e2e-${id}.mp4`,
      object_key: `e2e/${id}.mp4`,
      minio_upload_id: `upload-${id}`,
      size_bytes: 1024,
      owner_id: OWNER_ID,
    });
    videosCreados.push(id);
    return id;
  }

  const editar = (id: string) =>
    request(app.getHttpServer() as Parameters<typeof request>[0])
      .put(`/api/content/${id}/metadata`)
      .send({ title: 'Con broker inestable', visibility: 'public' });

  async function filaDe(id: string) {
    const [evento] = await eventosDelOutbox(db, { contentId: id });
    const [fila] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, evento.id));
    return fila;
  }

  const publicada = (id: string) =>
    esperarHasta(
      async () => (await filaDe(id)).published_at !== null,
      'que el outbox marque el evento como publicado',
    );

  beforeAll(async () => {
    m3Auth = await iniciarM3AuthDePrueba({ [OWNER_ID]: OWNER_ID });
    const config = construirRabbitmqConfig(new ConfigService());
    proxy = new ProxyTcp(
      process.env.RABBITMQ_HOST!,
      Number(process.env.RABBITMQ_PORT),
    );
    await proxy.levantar();
    const url = new URL(config.url);
    url.hostname = '127.0.0.1';
    url.port = String(proxy.puerto);
    // El broker está caído cuando arranca la API.
    await proxy.cortar();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider('RABBITMQ_CONFIG')
      .useValue({ ...config, url: url.toString() })
      .compile();
    app = moduleRef.createNestApplication();
    app.use(((request: Request, _response: Response, next: NextFunction) => {
      request.headers.authorization ??= `Bearer ${OWNER_ID}`;
      next();
    }) as RequestHandler);
    await app.init();
    db = app.get('DATABASE_CONNECTION');
    // Pendientes de otras suites: no interesan aquí.
    await db.delete(outboxEvents);
  }, 30_000);

  afterAll(async () => {
    await escucha?.cerrar();
    for (const id of videosCreados) {
      await db.delete(videos).where(eq(videos.id, id));
    }
    await app?.close();
    await proxy?.cortar();
    await m3Auth?.cerrar();
  });

  it('arranca sin broker, acepta la petición y deja el evento pendiente', async () => {
    const id = await crearVideo();

    const salud = await request(
      app.getHttpServer() as Parameters<typeof request>[0],
    )
      .get('/health')
      .expect(200);
    expect(salud.body).toMatchObject({ status: 'ok', rabbitmq: 'down' });

    await editar(id).expect(200);

    const fila = await filaDe(id);
    expect(fila.published_at).toBeNull();
    expect(fila.attempts).toBe(0);
    expect(publisher().conectado).toBe(false);
  });

  it('un evento sin ninguna cola ligada no se da por publicado', async () => {
    const [id] = videosCreados;
    await proxy.levantar();

    await esperarHasta(
      async () => (await filaDe(id)).last_error !== null,
      'el rechazo por mensaje no enrutable',
    );

    expect((await filaDe(id)).last_error).toContain('no enrutable');
    expect((await filaDe(id)).published_at).toBeNull();
  });

  it('entrega el pendiente cuando ya existe un consumidor', async () => {
    const [id] = videosCreados;
    escucha = await escucharEventos();

    const [recibido] = await escucha.esperar(id);

    expect(recibido.routingKey).toBe('m1.metadata.updated');
    expect(recibido.properties).toMatchObject({
      messageId: recibido.envelope.id,
      deliveryMode: 2,
      contentType: 'application/json',
      appId: 'module-1',
    });
    await publicada(id);

    const salud = await request(
      app.getHttpServer() as Parameters<typeof request>[0],
    )
      .get('/health')
      .expect(200);
    expect(salud.body).toMatchObject({ status: 'ok', rabbitmq: 'up' });
  });

  it('tras caer la conexión reconecta y no pierde lo publicado entretanto', async () => {
    await proxy.cortar();
    await esperarHasta(() => !publisher().conectado, 'la desconexión');
    const id = await crearVideo();

    await editar(id).expect(200);
    expect((await filaDe(id)).published_at).toBeNull();

    await proxy.levantar();
    await escucha!.esperar(id);
    await publicada(id);
  });

  it('si no se puede registrar el evento, el cambio se revierte', async () => {
    const id = await crearVideo();
    const insertar = vi
      .spyOn(app.get(OutboxRepository, { strict: false }), 'insertar')
      .mockRejectedValueOnce(new Error('fallo del outbox'));

    await editar(id).expect(500);
    insertar.mockRestore();

    const versiones = await db
      .select()
      .from(metadataVersions)
      .where(eq(metadataVersions.videoId, id));
    expect(versiones).toHaveLength(0);
    const [video] = await db.select().from(videos).where(eq(videos.id, id));
    expect(video.status).toBe('borrador');
  });
});
