# Publicación de M1 para despliegue centralizado

La referencia desplegable es `ghcr.io/sebasinmas/pubtube-modulo1:develop`. Es un índice OCI para `linux/amd64` y `linux/arm64`. Cada imagen lleva en su configuración `org.opencontainers.image.revision` con el SHA completo de Git (40 caracteres hexadecimales en minúsculas) y `org.opencontainers.image.source=https://github.com/sebasinmas/pubtube-modulo1`. La referencia inmutable para despliegue y rollback es `ghcr.io/sebasinmas/pubtube-modulo1@sha256:<64 caracteres hexadecimales>`.

## Controles de publicación

1. Calidad, unitarias y build habilitan la integración interna y la prueba con Gateway M4. Los builds nativos de publicación requieren que ambas integraciones pasen.
2. Cada build publica por digest. El CI combina los dos digests en el índice candidato `ci-<run_id>-<run_attempt>` y comprueba que GHCR entrega exactamente ese índice con ambas plataformas. Los tags `ci-*` son internos al CI y pueden corresponder a pruebas fallidas.
3. Los runners nativos descargan el candidato por digest, verifican arquitectura, digest y etiquetas OCI, y prueban la imagen con PostgreSQL migrado, Garage inicializado y RabbitMQ de prueba. Ambos deben obtener HTTP exitoso y los campos `status: ok`, `service: pubtube-modulo1` y `rabbitmq: up`.
4. La promoción toma un turno exclusivo, consulta la punta de `develop` y copia el índice validado a `:develop` por digest. Verifica que ambos tags devuelvan exactamente el mismo índice. Una ejecución cuyo SHA dejó de ser la punta falla en promoción. Los PR, las ejecuciones manuales y los pushes a `main` ejecutan sus comprobaciones de CI según corresponda.

GHCR conserva los tags de candidatos. La eliminación de una versión de GHCR afecta a su digest y a los tags asociados. Conservar las versiones activas y los digests registrados para rollback.

Antes de la primera promoción con este flujo, confirmar que terminaron las ejecuciones de la versión anterior del workflow que podían escribir `:develop`. La cola protege las promociones ejecutadas con el nuevo flujo.

## Comprobación manual

En [Actions de M1](https://github.com/sebasinmas/pubtube-modulo1/actions/workflows/ci.yml), buscar el último run de tipo `push` de `develop`. Confirmar que el run terminó en `success`, que los dos smoke tests pasaron y que el resumen de promoción contiene el digest y el SHA esperados. Con Docker Buildx y `jq`, comprobar GHCR desde el host integrador. Si el paquete requiere autenticación, iniciar sesión en GHCR con una credencial de lectura gestionada en ese host.

```bash
set -euo pipefail
repo=ghcr.io/sebasinmas/pubtube-modulo1
sha="REEMPLAZAR_CON_SHA_COMPLETO_DEL_RUN"
raw=$(mktemp)
trap 'rm -f "$raw"' EXIT
docker buildx imagetools inspect --raw "$repo:develop" > "$raw"
jq -e '[.manifests[].platform | select(.os == "linux") | .architecture]
  | sort == ["amd64", "arm64"]' "$raw"
digest="sha256:$(sha256sum "$raw" | cut -d ' ' -f1)"
printf '%s@%s\n' "$repo" "$digest"
docker pull "$repo@$digest"
docker image inspect "$repo@$digest" | jq -e --arg ref "$repo@$digest" --arg sha "$sha" '
  .[0] | (.RepoDigests | index($ref) != null) and
    .Config.Labels["org.opencontainers.image.revision"] == $sha and
    .Config.Labels["org.opencontainers.image.source"] == "https://github.com/sebasinmas/pubtube-modulo1"'
```

Sustituir el valor de `sha` por el SHA completo y cotejar el digest impreso con el resumen de Actions. Con el contenedor levantado, ejecutar desde un host con acceso HTTP al servicio. Ajustar la URL al puerto local o al DNS interno configurado.

```bash
set -o pipefail
curl -fsS --max-time 5 http://127.0.0.1:8000/api/content/health |
  jq -e '.status == "ok" and .service == "pubtube-modulo1" and .rabbitmq == "up"'
```

La ruta directa `/health` devuelve los mismos campos. Este endpoint comprueba que la API responde y expone el estado de RabbitMQ. La integración interna de CI cubre las operaciones con PostgreSQL y Garage.

## Configuración del integrador M4

El [desplegador de referencia de M4](https://github.com/TilinInsano312/PubTube-Mod4/blob/develop/scripts/ops/deploy.py) aplica este contrato a sus servicios. El equipo integrador debe configurar para M1 un origen de CI independiente (`sebasinmas/pubtube-modulo1`, flujo `ci.yml`, rama `develop`, evento `push`), su repositorio GHCR y su servicio Compose. Seleccionar un run exitoso, comparar la revisión OCI con su `head_sha`, fijar el servicio a `image: ghcr.io/sebasinmas/pubtube-modulo1@sha256:…` y volver a consultar la punta de M1 antes de aplicar el cambio. Guardar el digest previo para rollback y añadir la comprobación HTTP al despliegue. Si se usa Compose, el servicio de API debe consumir la referencia por digest mediante `image` y el integrador puede aplicar con `--no-build` tras completar los pasos previos. Configurar `MODULE1_URL=http://<servicio-m1>:8000` en Gateway y mantener la conectividad existente en la red de integración.

Dependencias y variables operativas:

- PostgreSQL 16 accesible en `DATABASE_URL`, con esquema M1 migrado.
- Garage S3 con buckets `videos` y `thumbnails` (o los nombres configurados), credenciales y permisos de M1. Configurar `MINIO_ENDPOINT`, `MINIO_PORT`, `MINIO_USE_SSL`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET_CONTENT`, `MINIO_BUCKET_THUMBNAILS` y `MINIO_PUBLIC_URL` para URLs prefirmadas accesibles al cliente.
- RabbitMQ de la plataforma accesible desde M1. Configurar `RABBITMQ_HOST`, `RABBITMQ_PORT`, `RABBITMQ_VHOST`, `RABBITMQ_USER`, `RABBITMQ_PASS` (acepta `RABBITMQ_PASSWORD`) y `RABBITMQ_EXCHANGE` (por defecto `pubtube.events`).
- API en `PORT=8000` y acceso interno desde Gateway. Mantener las credenciales, la autenticación y las redes en la configuración operativa existente. El Compose de referencia de M1 documenta el orden de arranque y los servicios de inicialización.

## Migraciones y rollback

Antes de actualizar la API, verificar que PostgreSQL está disponible, respaldar la base y probar la restauración. Aplicar las migraciones una sola vez por base y por actualización, con el despliegue serializado y usando el checkout del mismo SHA validado. Usar el servicio one-shot `migrate` del Compose de M1 (etapa `builder` del Dockerfile) o ejecutar `pnpm exec drizzle-kit migrate` desde ese checkout con las dependencias de desarrollo instaladas y el `DATABASE_URL` del entorno inyectado de forma segura. La imagen de API contiene dependencias de producción y el código compilado. Esperar la salida exitosa de las migraciones y del aprovisionamiento de Garage antes de iniciar la API. Si se requiere revertir la API, verificar primero que el esquema admite el digest anterior. Coordinar una restauración o una migración correctiva para cambios incompatibles.
