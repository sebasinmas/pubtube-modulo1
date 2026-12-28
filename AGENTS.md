# AGENTS.md

Guía para agentes y colaboradores. Ver también `CLAUDE.md` para comandos y arquitectura.

## Nomenclatura

```
Actas:          planning-s<n>.md · review-s<n>.md · retro-s<n>.md · daily-s<n>-<aaaa-mm-dd>.pdf
Burndown:       PubTube_Burndown_<Equipo>.xlsx  (un solo archivo con todos los sprints)
ADR:            <nnnn>-<titulo-en-kebab-case>.md  (ej. 0003-outbox-en-publicadores.md)
Ramas:          feat/US-A3-carga-resumible · fix/US-B2-dlq · docs/arreglo-nomenclatura
Commits:        feat(contenidos): agrega checksum para idempotencia de carga
Pull request:   título con el ID de la historia y descripción del impacto en contratos
```

- Las actas viven planas en `scrum/actas/`; el sprint va en el nombre, no en carpetas.
- Las ramas sin historia asociada (docs, chores) omiten el ID de la historia.
- Los commits siguen Conventional Commits (validado por el hook `commit-msg`).
- Toda PR debe indicar si cambia contratos (`docs/contratos/`) o dejar explícito que no los toca.

## 1. Alcance y límites de módulo (Bounded Context)

- **Alcance exclusivo:** este repositorio implementa únicamente el **Módulo 1 (Equipo A)**, con base de datos propia (`videos` y `metadata_versions`).
- **Prohibido invadir otros módulos:**
  - **Módulo 2:** no implementar broker RabbitMQ propio, event store, outbox/saga ni DLQ globales.
  - **Módulo 3:** no implementar scheduler de YouTube, OAuth 2.0, YouTube Data API v3 ni endpoints `/api/publish/*`; no expandir `YoutubeService` ni `VideoWorkerService` hacia lógica de M3.
  - **Módulo 4:** no implementar API Gateway, autenticación JWT real, notificaciones multicanal ni dashboard/panel WebSocket.
- **Fuera de alcance global:** edición o transcodificación de video, monetización/anuncios/analítica comercial, plataformas distintas de YouTube, recomendadores o generación de guiones con IA, y alta disponibilidad (HA) multi-región.
- Ante bloqueos por dependencias de otros módulos, usar stubs o dobles de prueba locales sin duplicar lógica ajena.

## 2. Regla de oro de contratos y trazabilidad

- Prohibido romper firmas REST o esquemas de eventos sin versionar (`/api/v2/...`, `version: 2`), aviso de **≥ 3 días** y acuerdo en reunión de integración (penalización `−0,5`).
- Eventos propios del Módulo 1 sobre `EventEnvelope` (`id`, `type`, `version`, `timestamp`, `correlationId`, `causationId`, `source: "module-1"`, `payload`):
  - `m1.video.uploaded`: `contentId`, `checksum`, `storageUrl` (opcionales: `sizeBytes`, `uploadedAt`).
  - `m1.metadata.updated`: `contentId`, `version`, `title`, `tags`, `visibility` (opcionales: `status`, `description`).
  - `m1.video.published`: `contentId`, `youtubeUrl`, `publishedAt` (opcionales: `youtubeVideoId`, `scheduledAt`).
- Se publica en `pubtube.events` pasando `tx` a `publish()` para que evento y cambio sean atómicos (outbox, `ADR/0003-outbox-en-publicadores.md`).
- Todo cambio de contrato debe actualizar `docs/contratos/*.schema.json` y los decoradores `@nestjs/swagger` en el mismo PR.
- Usar únicamente los códigos de error acordados: `CONTENT_NOT_FOUND`, `INVALID_METADATA`, `DUPLICATE_CONTENT`, `SCHEDULE_CONFLICT`, `QUOTA_EXCEEDED`, `OAUTH_ERROR`, `PUBLISH_FAILED`, `EVENT_VALIDATION_ERROR`, `UNAUTHORIZED`.
- Aceptar y registrar en logs el header `x-correlation-id` en todas las operaciones HTTP y eventos emitidos.

## 3. Stack, estilo y seguridad

- Proyecto **100% Free & Open Source** y reproducible en local mediante `docker compose up` con volúmenes persistentes (`pg_data`, `garage_data`).
- Stack congelado salvo ADR aprobado: NestJS 12, TypeScript ESM, Drizzle ORM, PostgreSQL 16, Garage S3, Vitest y pnpm.
- **Legado MinIO → Garage (`ADR/0002-migracion-minio-a-garage.md`):** no renombrar `MinioService`, las variables `MINIO_*` ni la columna `minio_upload_id`.
- Código, comentarios, logs, mensajes de error y documentación en **español**; imports relativos ESM obligatorios con extensión `.js`; evitar `any`; cero promesas flotantes y cero ciclos entre módulos (`madge`).
- **Seguridad:** cero secretos versionados (`−0,5` en Seguridad). Toda nueva variable de entorno debe declararse en `.env.example` sin secretos reales.

## 4. Estructura obligatoria y artefactos Scrum

- No borrar ni mover: `README.md`, `ROLES.md`, `docker-compose.yml`, `.env.example`, `ADR/`, `docs/contratos/`, `docs/diagramas/`, `scrum/actas/` ni `scrum/burndown/`.

## 5. Integridad académica para agentes de IA

- Prohibido fabricar actas Scrum que no ocurrieron, alterar o reconstruir el burndown artificialmente, o inventar ADRs sin una decisión real del equipo.
- Prohibido copiar código de otros equipos o de semestres anteriores; citar fuentes externas cuando aplique.

## 6. Definition of Done (DoD) y pruebas

- `pnpm run validate` y `pnpm run build` deben pasar en verde (prohibido saltar hooks con `git commit --no-verify`).
- **Pruebas unitarias (`*.spec.ts`):** sin red ni Docker, mocks tipados, variables con `vi.stubEnv`, fechas simuladas con fake `Date` y cobertura de dominio **≥ 70%**.
- **Pruebas de integración:** `pnpm test:integration` contra `docker-compose.test.yml`.
- **Base de datos y contratos:** ejecutar `pnpm run db:generate` si cambia `src/db/schema.ts`, mantener contratos sincronizados y verificar la reproducibilidad completa con `docker compose up`.
