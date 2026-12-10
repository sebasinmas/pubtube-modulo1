# Uso actual de mensajería en Módulo 1 y solicitud de feedback para integración real con RabbitMQ (Módulo 2)

> [!IMPORTANT]
> **Nota de estado (2026-12-10).** Este documento describe M1 **antes** de la integración con RabbitMQ y se conserva como la consulta original a M2. Lo implementado está en el [ADR 0003](../ADR/0003-outbox-en-publicadores.md) y en la sección "Eventos" del [README](../README.md).
>
> Siguen **sin confirmación de M2** (numeración de la sección 4):
>
> - **3:** red, vhost, usuario y permisos de M1. Se asume la red `pubtube-network` y el vhost `/`.
> - **6:** las routing keys `m1.*` se adoptaron según la issue #22.
> - **7:** la topología de M2 liga `q.m1.content` a `m3.publish.completed`, pero M1 solo publica.
> - **9:** M2 guarda `correlationId` y `causationId` como UUID; M1 reenvía `x-correlation-id` sin validar su formato.
> - **11 y 12:** formato de `storageUrl`, campos extra de `video.uploaded` (se mantienen) y si `metadata.updated` necesita `description` o `status`.
> - **13:** si `video.published` es de M1 o de M3 (hoy se envía como `m1.video.published`) y si faltan eventos para miniaturas o `listo → programado`.
> - **14:** reflejar el estado del broker en `/health` (no implementado).

> **Para:** Equipo del **Módulo 2** (Broker RabbitMQ / Bus de Eventos)  
> **De:** Equipo del **Módulo 1** (Gestión de Contenidos y Almacenamiento)  
> **Objetivo:** Explicar cómo estamos simulando y usando hoy la mensajería en Módulo 1, detallar **todos los procesos de negocio que se ven afectados** al pasar a un RabbitMQ real y recolectar el **feedback técnico de Módulo 2** antes de implementar el cliente definitivo.

---

## 1. Alcance y separación de responsabilidades

Respetando los límites de contexto del proyecto (`AGENTS.md`):

- **Módulo 1 (este repositorio)** es fuente de verdad del catálogo de contenidos (`videos` y `metadata_versions`) y del almacenamiento de objetos en Garage (S3). **No** implementa broker RabbitMQ propio, event store, sagas ni DLQ globales.
- **Módulo 2** define y administra el broker RabbitMQ, su topología, políticas de reintentos/DLQ y estándares del bus de eventos.
- **Objetivo del código que escribiremos luego en Módulo 1:** reemplazar únicamente nuestro stub en memoria por un cliente AMQP real conectado al RabbitMQ de Módulo 2, ajustando los puntos afectados en nuestros procesos sin romper la subida ni la gestión editorial.

---

## 2. Uso actual de la mensajería en Módulo 1 (estado simulado)

Actualmente, **no existe conexión real a RabbitMQ** ni dependencias AMQP instaladas en `package.json` ni servicio `rabbitmq` en los `docker-compose*.yml`. Toda la emisión de eventos se simula en memoria dentro del mismo proceso NestJS:

| Componente | Implementación actual | Archivo |
| :--- | :--- | :--- |
| Broker simulado | `MessageBrokerService` usando `EventEmitter2.emitAsync(...)` (`@nestjs/event-emitter`) | `src/infrastructure/messaging/message-broker.service.ts` |
| Inyección DI | Expuesto bajo el token `'MESSAGE_BROKER'` | `src/infrastructure/messaging/message-broker.module.ts` |
| Sobre estándar | Interfaz `EventEnvelope<T>` (`source: 'module1-content'`, `version: 1`) | `src/infrastructure/messaging/event-envelope.ts` |
| Contratos JSON Schema | Esquemas v1 para `video.uploaded` y `metadata.updated` | `docs/contratos/` |

### Firma actual que consumen nuestros servicios

Todos los controladores y servicios de Módulo 1 publican eventos llamando al mismo método:

```ts
await this.broker.publish(eventType, payload, {
  correlationId, // viene del header HTTP x-correlation-id (o se genera UUID v4)
  causationId,   // opcional; por defecto toma el mismo valor que correlationId
});
```

### Sobre estándar (`EventEnvelope`) que genera Módulo 1 hoy

Cada publicación envuelve el `payload` en esta estructura JSON:

```json
{
  "id": "b6d9f1a4-7b2b-4c4e-9d71-2f1f2c3f9e10",
  "type": "video.uploaded",
  "version": 1,
  "timestamp": "2026-10-06T19:00:00.000Z",
  "correlationId": "c8b2c1a0-5d8f-4e92-8b3a-7f6a2e1d4c90",
  "causationId": "c8b2c1a0-5d8f-4e92-8b3a-7f6a2e1d4c90",
  "source": "module1-content",
  "payload": {}
}
```

- `id`: UUID v4 único por evento emitido.
- `type`: nombre del evento (pensado como *routing key*, ej. `video.uploaded`).
- `version`: entero `1` (fijo actualmente).
- `timestamp`: fecha UTC en formato ISO-8601.
- `correlationId`: propagado desde el header HTTP `x-correlation-id` (si no llega, se genera UUID v4).
- `causationId`: por defecto igual a `correlationId` si no se indica otro explícitamente.
- `source`: fijo en `'module1-content'`.

---

## 3. Procesos de Módulo 1 afectados por RabbitMQ

### Resumen general

| Proceso en Módulo 1 | Punto de entrada / Trigger | Evento emitido | Contrato en `docs/contratos/` | Nivel de impacto al pasar a RabbitMQ real |
| :--- | :--- | :--- | :--- | :--- |
| **1. Subida resumible de videos** (`US-A1` / `US-A5`) | `POST /api/content/upload/:sessionId/complete` | `video.uploaded` | `video.uploaded.schema.json` | **Alto** (riesgo de pérdida silenciosa por idempotencia + latencia HTTP + formato payload) |
| **2. Edición de metadatos y paso a `listo`** (`US-A2` / `US-A4`) | `PUT /api/content/:contentId/metadata` y `POST /api/content/:contentId/listo` | `metadata.updated` | `metadata.updated.schema.json` | **Medio-Alto** (escritura dual tras commit de transacción) |
| **3. Publicación programada por cron** (`US-A4`) | `@Cron` cada 5 min (`VideoWorkerService`) | `video.published` | **No existe schema aún** | **Medio** (escritura dual tras transición + aclarar límite con M3) |
| **4. Pruebas de integración E2E** | `pnpm test:integration` (4 suites) | Todos los anteriores | Validado con Ajv | **Alto** (las 4 suites escuchan `EventEmitter2` directamente y dejarán de funcionar) |

A continuación se detalla **exactamente qué hace cada proceso hoy** y **cómo lo afecta** pasar del stub en memoria a RabbitMQ real.

---

### Proceso 1: Subida resumible de videos e idempotencia (`US-A1` / `US-A5`)

**Código:** `src/modules/videos/controllers/video-upload.controller.ts`

#### Qué NO usa RabbitMQ en la subida
1. `POST /api/content/init` — Valida formato (`mp4`/`mov`), tamaño (máx. 2 GB) y checksum declarado (409 si ya existe), inicia multipart upload en Garage y crea el registro en `borrador`.
2. `GET /api/content/:sessionId/part/:partNumber` — Genera URL prefirmada S3; el cliente sube las partes directo a Garage.
3. `GET /api/content/upload/:sessionId/status` — Consulta partes ya subidas en Garage para reanudar.

#### Qué SÍ usa RabbitMQ: `POST /api/content/upload/:sessionId/complete`
Secuencia actual dentro de `VideoUploadController.completeUpload` (líneas 318–455):

```text
1. Busca la sesión en PostgreSQL
   └─ Si ya tiene `checksum_sha256` → devuelve HTTP 200 inmediatamente (idempotencia, SIN publicar evento)
2. Ensambla el multipart en Garage (CompleteMultipartUpload)
3. Valida tamaño real del objeto en Garage (HeadObject → 422 SIZE_MISMATCH si difiere)
4. Calcula SHA-256 por stream desde Garage (GetObject → 422 INTEGRITY_CHECK_FAILED si difiere del declarado)
5. Persiste `checksum_sha256` en PostgreSQL con índice único (marcarComoSubido → 409 DUPLICATE_CONTENT si hubo carrera)
6. Publica `video.uploaded` vía `await this.broker.publish(...)`   ◄── AQUÍ ENTRA RABBITMQ
7. Devuelve HTTP 200 `{ status: 200, contentId, checksumSha256 }`
```

#### Payload real que emite hoy `video.uploaded`

```json
{
  "contentId": "11111111-1111-4111-8111-111111111111",
  "checksum": "a3f5...64-hex...",
  "storageUrl": "s3://videos/11111111-1111-4111-8111-111111111111/clase1.mp4",
  "sessionId": "11111111-1111-4111-8111-111111111111",
  "sizeBytes": 10485760,
  "checksumSha256": "a3f5...64-hex...",
  "uploadedAt": "2026-10-06T19:00:00.000Z"
}
```

> **Nota sobre campos:** los 3 primeros (`contentId`, `checksum`, `storageUrl`) son los requeridos en `docs/contratos/video.uploaded.schema.json`. Los otros 4 (`sessionId`, `sizeBytes`, `checksumSha256`, `uploadedAt`) son campos heredados que se dejaron por compatibilidad porque el esquema v1 no tiene `additionalProperties: false`.

#### Cómo lo afecta pasar a RabbitMQ real

1. **Riesgo crítico de evento perdido silenciosamente (escritura dual + idempotencia):**
   - Si en el intento 1 PostgreSQL guarda `checksum_sha256` (paso 5) y luego `broker.publish(...)` falla porque RabbitMQ está caído o da timeout (paso 6), el cliente recibe **HTTP 500**.
   - Cuando el cliente reintenta `POST /complete`, el paso 1 detecta `if (video.checksum_sha256)` y devuelve **`200 OK` sin volver a publicar `video.uploaded`**.
   - Resultado: el archivo queda subido en Garage y en la BD de Módulo 1, pero **el bus jamás recibe `video.uploaded`**.
2. **Latencia y disponibilidad acopladas al HTTP `200`:**
   - Como el `publish()` es `await` síncrono dentro del request HTTP, si RabbitMQ responde lento o requiere *Publisher Confirms*, el usuario queda esperando (o recibe error) después de haber completado la subida de un archivo grande.
3. **Validez de `storageUrl` y campos extra para los consumidores:**
   - Necesitamos confirmar si `s3://<bucket>/<videoId>/<filename>` sirve tal cual a los consumidores del bus y si los 4 campos extra deben retirarse o formalizarse.

---

### Proceso 2: Edición/versionado de metadatos y paso `borrador → listo` (`US-A2` / `US-A4`)

**Código:** `src/modules/videos/services/video-metadata.service.ts` (`actualizarMetadatos`, líneas 32–101) y `src/modules/videos/services/video-state.service.ts` (`marcarComoListo`, líneas 28–91).

#### Flujo actual en ambos endpoints

- **`PUT /api/content/:contentId/metadata`** (`VideoMetadataService.actualizarMetadatos`):
  1. Abre transacción PostgreSQL con bloqueo de fila (`SELECT ... FOR UPDATE`).
  2. Si el video estaba en `borrador`, lo actualiza a `listo`.
  3. Inserta nueva fila en `metadata_versions` con versión `ultima + 1`.
  4. Hace **commit** de la transacción.
  5. **Después del commit**, ejecuta `await this.broker.publish('metadata.updated', ...)`.
  6. Responde `HTTP 200`.

- **`POST /api/content/:contentId/listo`** (`VideoStateService.marcarComoListo`):
  1. Abre transacción PostgreSQL con `SELECT ... FOR UPDATE`.
  2. Exige que el video esté en `borrador`; cambia estado a `listo` e inserta versión `1` en `metadata_versions`.
  3. Hace **commit** de la transacción.
  4. **Después del commit**, ejecuta `await this.broker.publish('metadata.updated', ...)`.
  5. Responde `HTTP 200`.

#### Payload real que emite hoy `metadata.updated`

```json
{
  "contentId": "11111111-1111-4111-8111-111111111111",
  "version": 1,
  "title": "Introducción a PubTube",
  "tags": ["pubtube", "tutorial"],
  "visibility": "public"
}
```

#### Cómo lo afecta pasar a RabbitMQ real

1. **Inconsistencia BD ↔ Bus ante fallo del broker:** como la publicación ocurre después del commit en PostgreSQL, si RabbitMQ falla el cambio de metadatos (y el paso a `listo`) ya queda persistido en BD, pero el cliente recibe `500` y el evento no llega al bus.
2. **Transición de estado implícita:** actualmente el paso `borrador → listo` se anuncia únicamente mediante `metadata.updated` (no incluye el campo `status` ni un evento separado de cambio de estado).

---

### Proceso 3: Publicación programada vía cron (`US-A4`)

**Código:** `src/modules/videos/services/video-worker.service.ts` (`procesarVideosProgramados`, líneas 23–125).

#### Flujo actual
1. Un `@Cron` corre cada 5 minutos buscando videos en estado `programado` con `scheduled_at <= ahora`.
2. Verifica disponibilidad vía `YoutubeService` (stub/oEmbed actual).
3. Transiciona atómicamente en PostgreSQL `programado → publicado`.
4. **Después del commit**, llama `await this.broker.publish('video.published', ...)`.

#### Payload real que emite hoy `video.published`

```json
{
  "contentId": "11111111-1111-4111-8111-111111111111",
  "youtubeUrl": "https://www.youtube.com/watch?v=...",
  "scheduledAt": "2026-10-06T18:55:00.000Z",
  "publishedAt": "2026-10-06T19:00:00.000Z"
}
```

#### Cómo lo afecta pasar a RabbitMQ real

1. **Pérdida de evento sin reintento automático:** si `broker.publish` falla tras pasar el video a `publicado`, el siguiente tick del cron ya no lo vuelve a seleccionar porque solo consulta `status = 'programado'`.
2. **Contrato no formalizado:** a diferencia de `video.uploaded` y `metadata.updated`, `video.published` todavía no tiene esquema en `docs/contratos/` ni está listado en los eventos propios de Módulo 1 en `AGENTS.md`.

---

### Procesos de Módulo 1 que hoy NO interactúan con el broker

Para que Módulo 2 confirme si esto es lo esperado o si falta algún evento:

- **Subida de miniaturas (`POST /api/content/:id/thumbnail`, `US-A3`):** actualiza `videos.thumbnail_url`, pero **no emite evento**.
- **Transición `listo → programado` (`VideoStateService.marcarComoProgramado`):** actualiza estado y `scheduled_at` en BD, pero **no emite evento**.
- **Limpieza diaria de borradores abandonados (`VideoCleanupService`):** borra filas `borrador` sin checksum y aborta multiparts en Garage, **no emite evento**.
- **Consumo de eventos desde RabbitMQ:** hoy Módulo 1 **no consume ningún evento** (solo actúa como publicador).

---

### Impacto en el código interno y pruebas de Módulo 1

1. **Desacoplamiento de tipos:** hoy los controladores y servicios tipan `@Inject('MESSAGE_BROKER') private readonly broker: MessageBrokerService` contra la clase concreta. Al implementar RabbitMQ extraeremos una interfaz `MessageBroker` para aislar la lógica de negocio del cliente AMQP.
2. **Pruebas unitarias (`pnpm test`):** no se rompen mientras conservemos la firma `publish(eventType, payload, context)`. Solo se actualizará `message-broker.service.spec.ts`.
3. **Pruebas de integración E2E (`pnpm test:integration`):** las 4 suites (`content-upload.e2e-spec.ts`, `content-checksum.e2e-spec.ts`, `metadata-editing.e2e-spec.ts` y `youtube-publish-worker.e2e-spec.ts`) hoy resuelven `app.get(EventEmitter2)` para capturar eventos (e incluso espían `EventEmitter2.prototype.emitAsync`). Al reemplazar el stub, habrá que migrar estas 4 suites para validar mensajes reales en RabbitMQ.

---

## 4. Feedback y definiciones que necesitamos del Módulo 2

Para poder escribir el código de integración real en Módulo 1 sin retrabajo, necesitamos que **Módulo 2** nos confirme o corrija los siguientes puntos:

### A. Conexión, infraestructura y red Docker

1. **Variables de entorno estándar:** ¿usaremos una única `RABBITMQ_URL` (ej. `amqp://user:pass@rabbitmq:5672/pubtube`) o variables separadas (`RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_USER`, `RABBITMQ_PASS`, `RABBITMQ_VHOST`)?
2. **Imagen y versión exacta de RabbitMQ:** ¿qué tag oficial está usando Módulo 2 (ej. `rabbitmq:3.13-management-alpine` o `rabbitmq:4-management-alpine`) para replicarlo en nuestro entorno de pruebas?
3. **Red Docker compartida y credenciales:**
   - ¿Cuál es el nombre de la red Docker externa y del host del contenedor de RabbitMQ en integración?
   - ¿Cuál será el `vhost` y el usuario/permisos asignados a Módulo 1?

### B. Topología AMQP (Exchanges, Routing Keys, Colas y DLQ)

4. **Exchange principal:** ¿cuál es el nombre exacto y tipo de exchange donde debe publicar Módulo 1? *(Propuesta: un exchange `topic` durable compartido, ej. `pubtube.events`)*.
5. **Aprovisionamiento de topología:** ¿Módulo 2 crea los exchanges/colas/bindings/DLQ al arrancar (p. ej. `definitions.json` o script de setup) y Módulo 1 solo publica/verifica, o cada servicio debe hacer `assertExchange` con parámetros específicos?
6. **Convención de Routing Keys:** ¿la routing key coincide 1:1 con `envelope.type` (`video.uploaded`, `metadata.updated`) o lleva prefijo/versión (ej. `content.video.uploaded.v1`)?
7. **¿Módulo 1 debe consumir algún evento?** Confirmar si Módulo 1 seguirá siendo **solo publicador** o si Módulo 2 (u otro módulo) espera que consumamos eventos (p. ej. programación desde Módulo 3, estado de publicación, baja de usuarios, etc.). Si debemos consumir, necesitamos nombre de cola, bindings, `prefetch` y convención de DLX/DLQ.

### C. Formato del mensaje en cable (`EventEnvelope` y propiedades AMQP)

8. **AMQP estándar vs wrapper de framework:** ¿el bus espera el JSON directo de `EventEnvelope` sobre AMQP estándar (compatible con `amqplib` / cualquier lenguaje) o algún formato específico de librería (como el `{ pattern, data }` de `@nestjs/microservices`)? *(Recomendación de M1: AMQP estándar con JSON directo).*
9. **Validación de `EventEnvelope`:** ¿los 8 campos que generamos hoy (`id`, `type`, `version`, `timestamp`, `correlationId`, `causationId`, `source: "module1-content"`, `payload`) coinciden exactamente con lo que valida Módulo 2 (Event Store / validadores de esquema)?
10. **Propiedades y headers AMQP esperados al publicar:** confirmar si Módulo 2 espera que además del body JSON mapeemos estas propiedades nativas AMQP:
    - `contentType: 'application/json'`, `contentEncoding: 'utf-8'`
    - `deliveryMode: 2` (`persistent: true`)
    - `messageId = envelope.id`
    - `correlationId = envelope.correlationId`
    - `type = envelope.type`
    - `appId = 'module1-content'`
    - `headers`: `x-event-version`, `x-causation-id`, `x-correlation-id`

### D. Contratos de payload de los eventos de Módulo 1

11. **`video.uploaded`:**
    - ¿El formato `storageUrl: "s3://<bucket>/<videoId>/<filename>"` es el esperado por el resto de módulos?
    - ¿Debemos **retirar** los 4 campos extra heredados (`sessionId`, `sizeBytes`, `checksumSha256`, `uploadedAt`) para dejar el payload estrictamente igual a `video.uploaded.schema.json`, o alguno de esos campos les resulta útil y deberíamos agregarlo al schema?
12. **`metadata.updated`:** ¿el payload actual (`contentId`, `version`, `title`, `tags`, `visibility`) es suficiente o necesitan `description` y/o `status`?
13. **`video.published` y otros procesos:**
    - ¿Módulo 2 espera que Módulo 1 publique `video.published` (y formalicemos su JSON Schema), o ese evento pertenece al dominio de Módulo 3?
    - ¿Se requiere algún evento para miniaturas (`US-A3`) o para el paso `listo → programado`?

### E. Resiliencia, consistencia ante fallos y pruebas

14. **Garantía de entrega y manejo de fallo del broker en `POST /complete` y `PUT /metadata`:**
    - ¿Módulo 2 exige *Publisher Confirms* (`ConfirmChannel`) en los publicadores?
    - Ante el problema de escritura dual descrito en los Procesos 1, 2 y 3 (BD guarda el cambio, pero RabbitMQ falla al publicar): ¿prefieren que Módulo 1 implemente un mecanismo local ligero de reintento/outbox por módulo o Módulo 2 define un patrón/contrato estándar para todos los publicadores?
    - Si RabbitMQ está caído al arrancar Módulo 1, ¿debemos arrancar con reconexión automática en segundo plano y reflejar el estado en `/health`?
15. **Pruebas de integración de Módulo 1:** ¿nos pueden compartir la configuración mínima (o `definitions.json`) de RabbitMQ para levantar un contenedor efímero en `docker-compose.test.yml` y migrar nuestras pruebas E2E sin depender de levantar todos los módulos?

---

## 5. Próximos pasos en Módulo 1 tras recibir el feedback

Una vez que Módulo 2 responda los puntos de la sección 4, en Módulo 1 ejecutaremos el siguiente plan:

1. Extraer la interfaz `MessageBroker` y desacoplar los controladores/servicios de la clase concreta `MessageBrokerService`.
2. Implementar el adaptador real de RabbitMQ (`amqplib` / `amqp-connection-manager` o el cliente acordado) con reconexión automática, cierre limpio (`OnModuleDestroy`), *Publisher Confirms* y propiedades AMQP estándar.
3. Resolver el riesgo de pérdida de eventos en `VideoUploadController.completeUpload` (y en `VideoMetadataService` / `VideoStateService`) según la estrategia acordada en el punto 14.
4. Ajustar los payloads y actualizar `docs/contratos/*.schema.json` según los acuerdos de los puntos 11–13.
5. Agregar variables `RABBITMQ_*` a `.env.example` / `.env.test`, conectar la red/configuración en `docker-compose*.yml` y migrar las 4 suites E2E de `EventEmitter2` a RabbitMQ real.
