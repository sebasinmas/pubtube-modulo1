# Propietario verificable en eventos de contenido

`m1.video.uploaded` y `m1.metadata.updated` usan la versión 2 de su sobre e
incluyen `payload.ownerId`. M1 reenvía el Bearer original a `GET
/api/auth/me` de M3 y usa únicamente el UUID canónico de `data.id`. Ese UUID se
persiste en `videos.owner_id` al iniciar la carga y se reutiliza desde
PostgreSQL en los eventos posteriores. No se acepta `ownerId` desde el cuerpo
de la API ni se decodifica el JWT en M1.
Las routing keys (`m1.video.uploaded`, `m1.metadata.updated`) y el
`correlationId` conservan su semántica y formato.

M4 valida el JWT de entrada y conserva el Bearer al reenviar la solicitud a M1.
M1 consulta M3 usando el origen fijo de despliegue `M3_AUTH_BASE_URL`, con un
timeout acotado, sin redirecciones, cookies ni otros encabezados de identidad.
La consulta exige HTTP 200, `status: "ok"` y un UUID canónico en `data.id`; M1
establece `request.user.sub` únicamente con ese valor y reutiliza la identidad
durante la solicitud. Un Bearer ausente/inválido o un 401 de M3 responde 401; un
403 de M3 se conserva como 403; un fallo de transporte, timeout o respuesta
inválida de M3 responde 503 y detiene la operación.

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
La deduplicación por checksum no devuelve el identificador de un video privado
de otra cuenta.

Los ejemplos anonimizados del sobre, las propiedades AMQP y las routing keys
están en [`ejemplos/eventos-owner-v2.json`](ejemplos/eventos-owner-v2.json).
