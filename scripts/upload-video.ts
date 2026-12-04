import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';

const TAMANO_PARTE_BYTES = 5 * 1024 * 1024; // 5 MiB (mínimo S3 multipart)

const MIME_POR_EXTENSION: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

interface InitUploadResponse {
  status: number;
  uploadSessionId: string;
}

interface PresignedPartResponse {
  url: string;
}

interface CompleteUploadResponse {
  status: number;
  contentId: string;
  checksumSha256: string;
}

interface CatalogItem {
  id: string;
  filename: string;
  status: string;
  size_bytes: number;
  checksum_sha256: string | null;
}

interface CatalogResponse {
  items: CatalogItem[];
  totalItems: number;
}

interface ErrorPayload {
  message?: string | string[];
  error?: string;
  existingContentId?: string;
}

function imprimirUso(): void {
  console.error(
    [
      'Uso:',
      '  pnpm run demo:upload -- <ruta-al-video.mp4|.mov> [--no-checksum]',
      '',
      'Variables opcionales:',
      '  API_URL   URL base de la API (por defecto: http://localhost:8000)',
    ].join('\n'),
  );
}

async function calcularSha256(rutaArchivo: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(rutaArchivo);

  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }

  return hash.digest('hex');
}

async function leerErrorJson(res: Response): Promise<ErrorPayload> {
  try {
    return (await res.json()) as ErrorPayload;
  } catch {
    return {};
  }
}

function formatearMensajeError(payload: ErrorPayload, status: number): string {
  if (Array.isArray(payload.message)) {
    return payload.message.join('; ');
  }
  return payload.message ?? payload.error ?? `HTTP ${status}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const omitirChecksum = args.includes('--no-checksum');
  const rutaArgumento = args.find((arg) => !arg.startsWith('--'));

  if (!rutaArgumento) {
    imprimirUso();
    process.exit(1);
  }

  const rutaArchivo = resolve(process.cwd(), rutaArgumento);
  const extension = extname(rutaArchivo).toLowerCase();
  const mimeType = MIME_POR_EXTENSION[extension];

  if (!mimeType) {
    console.error(
      `❌ Formato no soportado ("${extension || 'sin extensión'}"). Solo se permiten archivos .mp4 y .mov.`,
    );
    process.exit(1);
  }

  let tamanoBytes: number;
  try {
    const info = await stat(rutaArchivo);
    if (!info.isFile()) {
      console.error(`❌ La ruta no corresponde a un archivo: ${rutaArchivo}`);
      process.exit(1);
    }
    tamanoBytes = info.size;
  } catch {
    console.error(`❌ No se encontró el archivo: ${rutaArchivo}`);
    process.exit(1);
  }

  if (tamanoBytes <= 0) {
    console.error('❌ El archivo está vacío (0 bytes).');
    process.exit(1);
  }

  const apiUrl = (process.env.API_URL ?? 'http://localhost:8000').replace(
    /\/+$/,
    '',
  );
  const filename = basename(rutaArchivo);
  const correlationId = randomUUID();
  const totalPartes = Math.max(1, Math.ceil(tamanoBytes / TAMANO_PARTE_BYTES));

  console.log(`📁 Archivo: ${filename} (${tamanoBytes} bytes, ${mimeType})`);
  console.log(`🔗 API: ${apiUrl} [CorrelationID: ${correlationId}]`);

  let checksumDeclarado: string | undefined;
  if (!omitirChecksum) {
    console.log('🔐 Calculando SHA-256 local...');
    checksumDeclarado = await calcularSha256(rutaArchivo);
    console.log(`   SHA-256: ${checksumDeclarado}`);
  }

  // 1. Iniciar sesión de subida
  console.log('\n1/4 Iniciando sesión de carga (POST /api/content/init)...');
  let initRes: Response;
  try {
    initRes = await fetch(`${apiUrl}/api/content/init`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-correlation-id': correlationId,
      },
      body: JSON.stringify({
        filename,
        mimeType,
        sizeBytes: tamanoBytes,
        ...(checksumDeclarado ? { checksum: checksumDeclarado } : {}),
      }),
    });
  } catch (error) {
    console.error(
      `❌ No se pudo conectar con la API en ${apiUrl}. ¿Está corriendo "pnpm run start:dev --env-file .env"?`,
    );
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (initRes.status === 409) {
    const err = await leerErrorJson(initRes);
    console.warn(
      `⚠️  Este video ya existe en el catálogo (409 DUPLICATE_CONTENT). ExistingContentID: ${err.existingContentId ?? 'N/D'}`,
    );
    process.exit(1);
  }

  if (!initRes.ok) {
    const err = await leerErrorJson(initRes);
    console.error(
      `❌ Error en init (${initRes.status}): ${formatearMensajeError(err, initRes.status)}`,
    );
    process.exit(1);
  }

  const { uploadSessionId } = (await initRes.json()) as InitUploadResponse;
  console.log(`   uploadSessionId: ${uploadSessionId}`);

  // 2 y 3. Obtener URL prefirmada por parte y subir directo a Garage S3
  console.log(
    `\n2/4 Subiendo ${totalPartes} parte(s) directo al object storage...`,
  );
  const parts: Array<{ PartNumber: number; ETag: string }> = [];
  const handle = await open(rutaArchivo, 'r');

  try {
    for (let partNumber = 1; partNumber <= totalPartes; partNumber++) {
      const urlRes = await fetch(
        `${apiUrl}/api/content/${uploadSessionId}/part/${partNumber}`,
      );
      if (!urlRes.ok) {
        const err = await leerErrorJson(urlRes);
        console.error(
          `❌ Error obteniendo URL de parte ${partNumber} (${urlRes.status}): ${formatearMensajeError(err, urlRes.status)}`,
        );
        process.exit(1);
      }

      const { url: presignedUrl } =
        (await urlRes.json()) as PresignedPartResponse;

      const offset = (partNumber - 1) * TAMANO_PARTE_BYTES;
      const bytesALeer = Math.min(TAMANO_PARTE_BYTES, tamanoBytes - offset);
      const buffer = Buffer.allocUnsafe(bytesALeer);
      const { bytesRead } = await handle.read(buffer, 0, bytesALeer, offset);
      const chunk = buffer.subarray(0, bytesRead);

      let putRes: Response;
      try {
        putRes = await fetch(presignedUrl, {
          method: 'PUT',
          body: chunk,
        });
      } catch (error) {
        const host = new URL(presignedUrl).host;
        console.error(
          `❌ No se pudo subir la parte ${partNumber} a ${host}. ` +
            'Si dice "garage:3900", detén el contenedor module1-content y levanta la API en el host con "pnpm run start:dev --env-file .env".',
        );
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }

      if (!putRes.ok) {
        console.error(
          `❌ Garage rechazó la parte ${partNumber} con HTTP ${putRes.status}.`,
        );
        process.exit(1);
      }

      const etag = putRes.headers.get('etag');
      if (!etag) {
        console.error(
          `❌ Garage no devolvió header ETag para la parte ${partNumber}.`,
        );
        process.exit(1);
      }

      parts.push({ PartNumber: partNumber, ETag: etag });
      console.log(
        `   ✓ Parte ${partNumber}/${totalPartes} subida (ETag: ${etag})`,
      );
    }
  } finally {
    await handle.close();
  }

  // 4. Completar subida
  console.log(
    '\n3/4 Completando subida y verificando integridad (POST /complete)...',
  );
  const completeRes = await fetch(
    `${apiUrl}/api/content/upload/${uploadSessionId}/complete`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-correlation-id': correlationId,
      },
      body: JSON.stringify({ parts }),
    },
  );

  if (!completeRes.ok) {
    const err = await leerErrorJson(completeRes);
    console.error(
      `❌ Error completando la subida (${completeRes.status}): ${formatearMensajeError(err, completeRes.status)}`,
    );
    process.exit(1);
  }

  const completado = (await completeRes.json()) as CompleteUploadResponse;

  // 5. Verificar en catálogo GET /api/content
  console.log('\n4/4 Consultando catálogo (GET /api/content)...');
  const catalogRes = await fetch(
    `${apiUrl}/api/content?status=borrador&page=1&size=10`,
    { headers: { 'x-correlation-id': correlationId } },
  );

  let encontradoEnCatalogo = false;
  if (catalogRes.ok) {
    const catalogo = (await catalogRes.json()) as CatalogResponse;
    encontradoEnCatalogo = catalogo.items.some(
      (item) => item.id === completado.contentId,
    );
  }

  console.log('\n✅ Video subido y verificado correctamente:');
  console.log(`   contentId:            ${completado.contentId}`);
  console.log(`   checksumSha256:       ${completado.checksumSha256}`);
  console.log(`   correlationId:        ${correlationId}`);
  console.log(
    `   visible en catálogo:  ${encontradoEnCatalogo ? 'sí (estado borrador)' : 'revisar paginación'}`,
  );
  console.log('\nPuedes comprobar el objeto en Garage con:');
  console.log('   docker exec module1-garage /garage bucket info videos');
}

void main();
