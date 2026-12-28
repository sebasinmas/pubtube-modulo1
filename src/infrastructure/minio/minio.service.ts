import { Injectable, Logger } from '@nestjs/common';
import {
  S3Client,
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  ListPartsCommand,
  UploadPartCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  AbortMultipartUploadCommand,
  type CompleteMultipartUploadCommandOutput,
  type Part,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

@Injectable()
export class MinioService {
  private readonly logger = new Logger(MinioService.name);
  public readonly client: S3Client;
  private readonly presignClient: S3Client;

  constructor() {
    const protocol = process.env.MINIO_USE_SSL === 'true' ? 'https' : 'http';
    const port = process.env.MINIO_PORT || process.env.MINIO_API_PORT || '9000';
    const host = process.env.MINIO_ENDPOINT || 'localhost';
    const endpoint = `${protocol}://${host}:${port}`;

    this.client = new S3Client({
      endpoint,
      region: 'us-east-1',
      credentials: {
        accessKeyId: process.env.MINIO_ACCESS_KEY || 'minioadmin',
        secretAccessKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
      },
      forcePathStyle: true,
    });

    const rawPublicUrl = process.env.MINIO_PUBLIC_URL?.trim();
    const publicUrl = rawPublicUrl ? rawPublicUrl.replace(/\/+$/, '') : '';
    if (publicUrl) {
      let parsed: URL;
      try {
        parsed = new URL(publicUrl);
      } catch {
        throw new Error(
          `MINIO_PUBLIC_URL inválida ("${rawPublicUrl}"): debe ser una URL http:// o https:// válida`,
        );
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(
          `MINIO_PUBLIC_URL inválida ("${rawPublicUrl}"): solo se admite http:// o https://`,
        );
      }
      this.presignClient = new S3Client({
        endpoint: publicUrl,
        region: 'us-east-1',
        credentials: {
          accessKeyId: process.env.MINIO_ACCESS_KEY || 'minioadmin',
          secretAccessKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
        },
        forcePathStyle: true,
      });
    } else {
      if (
        process.env.NODE_ENV === 'production' ||
        host === 'garage' ||
        host === 'minio'
      ) {
        this.logger.warn(
          `MINIO_PUBLIC_URL no está configurada; las URLs prefirmadas usarán el endpoint interno "${endpoint}" y pueden ser inaccesibles desde el navegador.`,
        );
      }
      this.presignClient = this.client;
    }

    this.logger.log('Cliente S3/MinIO inicializado correctamente.');
  }

  async getPresignedUrl(
    bucketName: string,
    objectName: string,
    uploadId: string,
    partNumber: number,
    expiryInSeconds: number = 900,
  ): Promise<string> {
    try {
      const command = new UploadPartCommand({
        Bucket: bucketName,
        Key: objectName,
        UploadId: uploadId,
        PartNumber: partNumber,
      });

      return await getSignedUrl(this.presignClient, command, {
        expiresIn: expiryInSeconds,
      });
    } catch (error) {
      this.logger.error('Error al generar URL prefirmada: ', error);
      throw error;
    }
  }

  async createMultipartUpload(
    objectName: string,
    contentType?: string,
  ): Promise<string> {
    const command = new CreateMultipartUploadCommand({
      Bucket: process.env.MINIO_BUCKET_CONTENT!,
      Key: objectName,
      ...(contentType ? { ContentType: contentType } : {}),
    });

    const response = await this.client.send(command);
    return response.UploadId!;
  }

  async listParts(
    bucket: string,
    object: string,
    uploadId: string,
  ): Promise<Part[]> {
    const command = new ListPartsCommand({
      Bucket: bucket,
      Key: object,
      UploadId: uploadId,
    });

    const response = await this.client.send(command);
    return response.Parts || [];
  }

  async completeMultipartUpload(
    bucket: string,
    object: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<CompleteMultipartUploadCommandOutput> {
    const formattedParts = parts.map((p) => ({
      PartNumber: p.partNumber,
      ETag: p.etag,
    }));

    const command = new CompleteMultipartUploadCommand({
      Bucket: bucket,
      Key: object,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: formattedParts,
      },
    });

    return this.client.send(command);
  }

  /*
    Calcula el SHA-256 del objeto ya ensamblado, releyéndolo desde MinIO.
    El backend nunca ve los bytes durante la subida (van del cliente a MinIO
    directo por URL prefirmada), así que esto solo puede hacerse DESPUÉS de
    completar el multipart. 
  */
  async calcularChecksumSha256(
    bucket: string,
    object: string,
  ): Promise<string> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: bucket, Key: object }),
    );

    const hash = createHash('sha256');
    const stream = response.Body as Readable;

    for await (const chunk of stream) {
      hash.update(chunk as Buffer);
    }

    return hash.digest('hex');
  }

  /*
    Tamaño real en bytes del objeto ensamblado (HeadObject, sin descargarlo).
  */
  async obtenerTamanoObjeto(bucket: string, object: string): Promise<number> {
    const info = await this.obtenerMetadatosObjeto(bucket, object);
    return info.sizeBytes;
  }

  async obtenerMetadatosObjeto(
    bucket: string,
    object: string,
  ): Promise<{ sizeBytes: number; contentType?: string }> {
    const response = await this.client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: object }),
    );
    return {
      sizeBytes: response.ContentLength ?? 0,
      ...(response.ContentType ? { contentType: response.ContentType } : {}),
    };
  }

  /*
    Aborta un multipart en curso y libera en Garage las partes ya subidas.
  */
  async abortarMultipartUpload(
    bucket: string,
    object: string,
    uploadId: string,
  ): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: bucket,
        Key: object,
        UploadId: uploadId,
      }),
    );
  }

  /*
    Borra un objeto ya ensamblado (duplicado o con integridad fallida) para no
    dejar huérfanos en el bucket. DeleteObject es idempotente en S3/Garage:
    si la clave no existe responde 204 igual.
  */
  async eliminarObjeto(bucket: string, object: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: object }),
    );
  }

  /*
    Sube un objeto pequeño de una sola vez (miniaturas). Para videos se sigue
    usando el multipart con URLs prefirmadas.
  */
  async subirObjeto(
    bucket: string,
    object: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: object,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /*
    URL prefirmada de lectura de corta duración. La usará ffmpeg para extraer
    un frame sin descargar el video completo.
  */
  async obtenerUrlLectura(
    bucket: string,
    object: string,
    expiryInSeconds: number = 300,
  ): Promise<string> {
    return getSignedUrl(
      this.presignClient,
      new GetObjectCommand({ Bucket: bucket, Key: object }),
      { expiresIn: expiryInSeconds },
    );
  }

  /** URL de descarga firmada con el endpoint S3 interno usado por la API. */
  async obtenerUrlLecturaInterna(
    bucket: string,
    object: string,
    contentType: string,
    expiryInSeconds: number = 3600,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: object,
        ResponseContentType: contentType,
      }),
      { expiresIn: expiryInSeconds },
    );
  }

  /*
    URL persistente del objeto para el contrato m1.video.uploaded. Se usa el
    esquema s3:// (bucket + key) en vez de una URL HTTP: no caduca como una
    prefirmada y no depende del endpoint con el que se firmó la API.
  */
  obtenerStorageUrl(bucket: string, object: string): string {
    return `s3://${bucket}/${object}`;
  }
}
