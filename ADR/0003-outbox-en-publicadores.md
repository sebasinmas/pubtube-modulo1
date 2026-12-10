# ADR 0003: Outbox transaccional para publicar eventos en RabbitMQ

> **Nota:** Se utilizó Inteligencia Artificial (IA) como apoyo en la redacción de este documento.

- **Fecha:** 2026-12-09
- **Estado:** Propuesto (pendiente de revisión del equipo)

## Contexto

M1 debe publicar sus eventos en el exchange `pubtube.events` (issue #22). Publicar después del commit deja una escritura dual: si el broker está caído, el cambio queda en PostgreSQL y el evento se pierde. En `POST /complete` ni el reintento del cliente lo recuperaba, porque una sesión ya completada responde 200 sin volver a publicar.

## Decisión

- Cada evento se inserta en la tabla `outbox_events` **en la misma transacción** que el cambio que lo origina (`PublishContext.tx`).
- Un relay lo envía después del commit, con publisher confirms y `mandatory`, y lo marca como publicado solo con ack.
- Nunca se descarta: los fallos se reintentan con backoff y quedan registrados en `last_error`.

## Alternativa descartada

Cola en memoria con reintentos: no exige migración, pero pierde lo pendiente en cada reinicio o despliegue.

## Consecuencias

- Entrega **at-least-once**: los consumidores deben deduplicar por `id` del sobre.
- No se garantiza el orden entre eventos cuando hay reintentos.
- Latencia adicional de hasta `OUTBOX_POLL_MS` (1 s por defecto).
- La tabla crece: la purga de filas publicadas queda pendiente.
- Es un outbox local del publicador; el broker, la topología y las DLQ siguen siendo de M2.
