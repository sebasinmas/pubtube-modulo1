import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  type ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AllExceptionsFilter } from './all-exceptions.filter.js';

interface MocksHttpHost {
  host: ArgumentsHost;
  status: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
}

function crearHostHttp(opciones?: {
  method?: string;
  url?: string;
  correlationHeader?: string | string[];
  responseCorrelationHeader?: string;
}): MocksHttpHost {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const getHeader = vi.fn((nombre: string) =>
    nombre.toLowerCase() === 'x-correlation-id'
      ? opciones?.responseCorrelationHeader
      : undefined,
  );

  const request = {
    method: opciones?.method ?? 'GET',
    url: opciones?.url ?? '/api/content/123',
    headers:
      opciones?.correlationHeader === undefined
        ? {}
        : { 'x-correlation-id': opciones.correlationHeader },
  } as unknown as Request;

  const response = {
    status,
    getHeader,
  } as unknown as Response;

  const host = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ArgumentsHost;

  return { host, status, json };
}

describe('AllExceptionsFilter', () => {
  let filter: AllExceptionsFilter;

  beforeEach(() => {
    filter = new AllExceptionsFilter();
  });

  it.each([
    [
      HttpStatus.BAD_REQUEST,
      {
        statusCode: 400,
        error: 'INVALID_METADATA',
        message: 'Título requerido',
      },
    ],
    [
      HttpStatus.NOT_FOUND,
      {
        statusCode: 404,
        error: 'CONTENT_NOT_FOUND',
        message: 'Contenido no encontrado',
      },
    ],
    [
      HttpStatus.CONFLICT,
      {
        statusCode: 409,
        error: 'DUPLICATE_CONTENT',
        message: 'Contenido duplicado',
      },
    ],
    [
      HttpStatus.GONE,
      { statusCode: 410, error: 'GONE', message: 'Recurso expirado' },
    ],
    [
      HttpStatus.PAYLOAD_TOO_LARGE,
      {
        statusCode: 413,
        error: 'PAYLOAD_TOO_LARGE',
        message: 'Archivo muy grande',
      },
    ],
    [
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      {
        statusCode: 415,
        error: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Formato no soportado',
      },
    ],
    [
      HttpStatus.UNPROCESSABLE_ENTITY,
      {
        statusCode: 422,
        error: 'UNPROCESSABLE_ENTITY',
        message: 'Entidad no procesable',
      },
    ],
  ])(
    'preserva intacto el contrato HTTP %i de HttpException',
    (codigo, payload) => {
      const loggerErrorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const { host, status, json } = crearHostHttp();

      filter.catch(new HttpException(payload, codigo), host);

      expect(status).toHaveBeenCalledWith(codigo);
      expect(json).toHaveBeenCalledWith(payload);
      expect(loggerErrorSpy).not.toHaveBeenCalled();
    },
  );

  it('normaliza HttpException con cuerpo string preservando el código de estado', () => {
    const { host, status, json } = crearHostHttp();

    filter.catch(
      new HttpException('No autorizado', HttpStatus.UNAUTHORIZED),
      host,
    );

    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({
      statusCode: 401,
      message: 'No autorizado',
    });
  });

  it('captura errores no HttpException, responde 500 y registra x-correlation-id en el log', () => {
    vi.stubEnv('NODE_ENV', 'test');
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { host, status, json } = crearHostHttp({
      method: 'PUT',
      url: '/api/content/abc/metadata',
      correlationHeader: 'corr-err-99',
    });

    const errorInterno = new Error('Fallo de conexión a PostgreSQL');
    filter.catch(errorInterno, host);

    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[CorrelationID: corr-err-99]'),
      errorInterno.stack,
    );
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Fallo de conexión a PostgreSQL'),
      errorInterno.stack,
    );
    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Fallo de conexión a PostgreSQL',
    });
  });

  it('usa el header x-correlation-id de la respuesta si no vino en la petición', () => {
    vi.stubEnv('NODE_ENV', 'test');
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { host } = crearHostHttp({
      responseCorrelationHeader: 'corr-res-123',
    });

    filter.catch('fallo inesperado sin Error', host);

    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[CorrelationID: corr-res-123]'),
      undefined,
    );
  });

  it('oculta detalles internos y stacktraces al cliente cuando NODE_ENV=production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const loggerErrorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { host, status, json } = crearHostHttp({
      correlationHeader: 'corr-prod-1',
    });

    const errorInterno = new Error('ECONNREFUSED 10.0.0.5:5432 secret-detail');
    filter.catch(errorInterno, host);

    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('[CorrelationID: corr-prod-1]'),
      errorInterno.stack,
    );
    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(json).toHaveBeenCalledWith({
      statusCode: 500,
      message: 'Error interno del servidor',
    });
  });
});
