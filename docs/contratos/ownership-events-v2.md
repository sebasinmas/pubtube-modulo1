# Propietario verificable en eventos de contenido

`m1.video.uploaded` y `m1.metadata.updated` usan la versión 2 de su sobre e
incluyen `payload.ownerId`. El valor es el `sub` opaco de la sesión autenticada:
se obtiene del contexto de autenticación de confianza (`request.user.sub`) al
crear la carga, se persiste en `videos.owner_id` y se reutiliza desde PostgreSQL
en los eventos posteriores. No se acepta `ownerId` desde el cuerpo de la API.
Las routing keys (`m1.video.uploaded`, `m1.metadata.updated`) y el
`correlationId` conservan su semántica y formato.

El adaptador de autenticación externo debe establecer `request.user.sub` después
de verificar la sesión. Si no hay un `sub` no vacío, la API rechaza el inicio de
la carga con `UNAUTHORIZED`.

Los registros existentes reciben `owner_id = NULL`; no se realiza backfill ni
atribución automática. Si un registro no tiene propietario verificable, las
operaciones que producirían `m1.video.uploaded` o `m1.metadata.updated` se
rechazan con `UNAUTHORIZED` antes de guardar cambios o publicar eventos. El
registro puede resolverse mediante un proceso administrativo acordado, usando
una fuente de propiedad verificable; hasta entonces no se emite un evento con
un propietario supuesto.

Los ejemplos anonimizados del sobre, las propiedades AMQP y las routing keys
están en [`ejemplos/eventos-owner-v2.json`](ejemplos/eventos-owner-v2.json).
