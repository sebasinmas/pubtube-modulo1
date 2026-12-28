# Respuesta de Módulo 1 a Módulo 2 — Alineación e Integración con RabbitMQ

> **Para:** Equipo del **Módulo 2** (Núcleo Pub/Sub y Orquestación)  
> **De:** Equipo del **Módulo 1** (Gestión de Contenidos y Almacenamiento)  
> **Asunto:** Cambios aplicados en Módulo 1 según `respuesta-modulo1.md`, respuestas a preguntas abiertas y pendiente del consumidor `q.m1.content`

---

## 1. Resumen de estado

Toda la capa de **publicación confiable de Módulo 1 hacia RabbitMQ (`pubtube.events`)** quedó alineada a las definiciones enviadas por Módulo 2 y validada con pruebas unitarias e integración real contra `rabbitmq:4-management-alpine`.

- **Completado y listo para integrar con el broker de M2:** `EventEnvelope`, prefijo `m1.*`, `source: "module-1"`, `causationId: null`, validación UUID estricta, **Transactional Outbox** + relay con **Publisher Confirms**, propiedades AMQP recomendadas, contratos JSON Schema actualizados, variables de entorno / Docker y `/health`.
- **Pendiente (próximo PR acotado):** consumidor de la cola `q.m1.content` (`m3.publish.completed`), a la espera de confirmar el payload JSON exacto de `m3.publish.completed` (ver §4).

---

## 2. Cambios realizados en Módulo 1 (checklist frente a Sección F de M2)

| Requisito de M2 | Estado en M1 | Detalle implementado |
| :--- | :---: | :--- |
| Prefijo `m1.` en `type` y routing key | ✅ | `m1.video.uploaded`, `m1.metadata.updated`, `m1.video.published`. La routing key es exactamente `envelope.type`. |
| `source = "module-1"` | ✅ | Actualizado en `MessageBrokerService`, propiedades AMQP (`appId`), schemas JSON y `AGENTS.md`. |
| `causationId: null` si no hay evento padre | ✅ | Ya no copia `correlationId`; queda en `null` por defecto (`EventEnvelope.causationId: string \| null`). |
| `id`, `correlationId`, `causationId` UUID válidos | ✅ | `id` siempre es UUID v4; si `x-correlation-id` llega ausente o sin formato UUID válido, se reemplaza por un UUID v4 nuevo (con `warn` en logs); si `causationId` no es UUID válido, se descarta a `null`. Así nunca fallan las columnas `UUID` del Event Store. |
| Mismo `id` entre reintentos | ✅ | El evento se persiste una vez en `outbox_events` y el relay reenvía exactamente ese mismo `envelope` y `id` en cada reintento. |
| Transactional Outbox + Publisher Confirms | ✅ | Tabla `outbox_events` en PostgreSQL de M1, escrita dentro de la **misma transacción** que `marcarComoSubido`, `actualizarMetadatos`, `marcarComoListo` y `VideoWorkerService`. El relay usa `ConfirmChannel` (`amqplib`), backoff exponencial y solo marca `published_at` tras el `ack` del broker. |
| JSON plano + propiedades AMQP recomendadas | ✅ | Body JSON directo del `EventEnvelope` sin wrapper de framework; propiedades `contentType: 'application/json'`, `contentEncoding: 'utf-8'`, `deliveryMode: 2` (`persistent: true`), `messageId`, `correlationId`, `type`, `appId: 'module-1'`. Se retiraron headers innecesarios (`x-event-version`, `x-causation-id`). |
| Contratos `docs/contratos/*.schema.json` | ✅ | Actualizados los 3 esquemas (`video.uploaded.schema.json`, `metadata.updated.schema.json`, `video.published.schema.json`) con `source: "module-1"`, `causationId: ["string", "null"]`, patrón UUID y los campos opcionales acordados (ver §2.1). |
| Variables de entorno y Docker | ✅ | `rabbitmq.config.ts` acepta `RABBITMQ_PASS` (estándar M2) manteniendo compatibilidad con `RABBITMQ_PASSWORD`. `docker-compose.yml` agrega `extra_hosts: ["host.docker.internal:host-gateway"]` para conectar al broker de M2 en `127.0.0.1:5672` desde Docker en Linux. |
| `/health` con estado del broker sin bloquear arranque | ✅ | `GET /health` y `GET /api/content/health` responden siempre HTTP `200` con `status: "ok"` y el campo informativo `rabbitmq: "up" \| "down"`. Si el broker está caído al arrancar, la API inicia igual y el outbox retiene los eventos. |
| Migración de suites E2E a RabbitMQ real | ✅ | Todas las suites de integración (`content-upload`, `content-checksum`, `metadata-editing`, `youtube-publish-worker` y `rabbitmq-outbox`) corren contra `rabbitmq:4-management-alpine` con cola exclusiva temporal sobre `pubtube.events`. |
| Consumidor `q.m1.content` (`m3.publish.completed`) | ⏳ | Pendiente de confirmar el esquema JSON del payload de `m3.publish.completed` (ver §4). |

### 2.1. Payloads actualizados emitidos por Módulo 1

- **`m1.video.uploaded`** (`docs/contratos/video.uploaded.schema.json`):
  - Requeridos: `contentId`, `checksum`, `storageUrl` (`s3://<bucket>/<videoId>/<archivo>`).
  - Opcionales enviados: `sizeBytes`, `uploadedAt`.
  - Retirados del evento: `sessionId` y `checksumSha256`.
- **`m1.metadata.updated`** (`docs/contratos/metadata.updated.schema.json`):
  - Requeridos: `contentId`, `version`, `title`, `tags`, `visibility`.
  - Opcionales enviados: `status` (estado resultante del video, ej. `"listo"`) y `description` (cuando existe).
- **`m1.video.published`** (`docs/contratos/video.published.schema.json`):
  - Requeridos: `contentId`, `youtubeUrl`, `publishedAt`.
  - Opcionales enviados: `youtubeVideoId` (extraído de `youtubeUrl` cuando aplica) y `scheduledAt` (cuando existe).

---

## 3. Respuestas a las preguntas abiertas de Módulo 2 (Sección G)

### G1. ¿M1 corre en el host o en un contenedor?
Módulo 1 soporta **ambos modos** en desarrollo y ya quedó configurado para los dos:
- **En el host (`pnpm run start:dev`):** usa `RABBITMQ_HOST=127.0.0.1` y `RABBITMQ_PORT=5672` (valores por defecto en `.env.example`), conectando directo al puerto loopback de M2.
- **En contenedor (`docker compose up`):** usa `RABBITMQ_DOCKER_HOST=host.docker.internal` junto con `extra_hosts: ["host.docker.internal:host-gateway"]` (ya agregado en `docker-compose.yml`), o bien `docker-compose.integration.yml` si se conecta por red Docker externa compartida.

### G2. ¿El cron de `video.published` seguirá existiendo en producción o se retirará cuando M3 publique?
El cron (`VideoWorkerService`) se mantiene activo mientras Módulo 3 no esté integrado en producción. Su transición en base de datos (`programado → publicado`) ya es atómica mediante `UPDATE ... WHERE id = $1 AND status = 'programado'`, lo que evita doble transición en BD. Cuando Módulo 3 comience a emitir `m3.publish.completed` en producción, retiraremos/desactivaremos el cron para evitar competencia entre ambos flujos.

### G3. ¿M4 necesita una URL descargable del video?
Por ahora mantenemos `storageUrl: "s3://<bucket>/<videoId>/<archivo>"` en `m1.video.uploaded` sin cambios. Como las URLs prefirmadas S3 caducan en minutos y dependen del host con el que se firman, si Módulo 4 necesita descargar o previsualizar el video, nuestra preferencia es exponer un endpoint en Módulo 1 para emitir una URL prefirmada bajo demanda (o coordinar directamente con Módulo 4 si requieren otro campo).

---

## 4. Pendiente para cerrar el 100%: consumidor de `q.m1.content` (`m3.publish.completed`)

Dejamos el consumidor de `q.m1.content` para el siguiente PR acotado para no inventar nombres de campos ni asumir contrato de Módulo 3. Las reglas AMQP ya quedaron claras (`prefetch = 1`, ACK manual, `nack(requeue = false)`, conteo de `x-death` sumando `q.m1.content` + `q.m1.content.retry` hasta 3 entregas → `pubtube.events.dlq` con routing key `q.m1.content`).

Para implementarlo y dejarlo probado de una sola vez, necesitamos que nos confirmen (M2 / M3):

1. **Payload JSON exacto (o JSON Schema) de `m3.publish.completed`:** nombres y tipos exactos de los campos (por ejemplo: `contentId`, `youtubeUrl`, `youtubeVideoId`, `publishedAt`).
2. **Efecto esperado en Módulo 1 al recibir `m3.publish.completed`:** confirmar si debemos actualizar el video de forma idempotente a `status = 'publicado'` y persistir `youtube_url` (sin emitir `m1.video.published` para no duplicar la señal de publicación, o si se espera algún otro efecto).
3. *(Opcional para pruebas E2E)* Si nos pueden compartir copia de `rabbitmq/definitions.json` y `rabbitmq/rabbitmq.conf` de M2, podremos validar también el flujo completo de `q.m1.content` → `.retry` → `.dlq` en nuestra suite de integración.
