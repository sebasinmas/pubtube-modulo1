# Propietario verificable en eventos de contenido

`m1.video.uploaded` y `m1.metadata.updated` usan la versión 2 de su sobre e
incluyen `payload.ownerId`. El valor es el `sub` opaco de la sesión autenticada:
se obtiene del contexto de autenticación de confianza (`request.user.sub`) al
crear la carga, se persiste en `videos.owner_id` y se reutiliza desde PostgreSQL
en los eventos posteriores. No se acepta `ownerId` desde el cuerpo de la API.
Las routing keys (`m1.video.uploaded`, `m1.metadata.updated`) y el
`correlationId` conservan su semántica y formato.

El adaptador de autenticación externo debe establecer `request.user.sub` después
de verificar la sesión. Todas las rutas HTTP de contenido requieren un `sub` no
vacío; si falta, responden `401 UNAUTHORIZED`.

Los registros existentes reciben `owner_id = NULL`; no se realiza backfill ni
atribución automática. Los registros sin propietario no quedan accesibles por
las rutas de contenido: responden `404 CONTENT_NOT_FOUND`, igual que un recurso
inexistente o privado ajeno. El registro puede resolverse mediante un proceso
administrativo acordado, usando una fuente de propiedad verificable; hasta
entonces no se emite un evento con un propietario supuesto.

El propietario puede acceder a todas las visibilidades. Otras identidades
verificadas pueden descubrir contenido `public` en el catálogo y leer sus
metadatos vigentes; `unlisted` se puede leer por ID conocido y no aparece en el
catálogo; `private` solo es accesible por su propietario. El historial completo,
incluidas las versiones puntuales, es exclusivo del propietario. Todas las
escrituras y operaciones de sesión de subida se filtran por `owner_id`; la
condición de propietario forma parte de la propia operación SQL de escritura.

Los ejemplos anonimizados del sobre, las propiedades AMQP y las routing keys
están en [`ejemplos/eventos-owner-v2.json`](ejemplos/eventos-owner-v2.json).
