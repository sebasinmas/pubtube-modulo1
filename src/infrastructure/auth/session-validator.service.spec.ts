import { HttpService } from '@nestjs/axios';
import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Observable, of } from 'rxjs';
import { SessionValidatorService } from './session-validator.service.js';

const UUID_CUENTA = '84f5ce4a-47c7-47b9-b38d-8f05a1bade2f';
const TOKEN = 'token-de-prueba-m3';

function crearServicio(status: number, data: unknown) {
  const get = vi.fn().mockReturnValue(of({ status, data }));
  const servicio = new SessionValidatorService({
    get,
  } as unknown as HttpService);
  return { servicio, get };
}

describe('SessionValidatorService: identidad consultada en M3', () => {
  beforeEach(() => {
    vi.stubEnv('M3_AUTH_BASE_URL', 'http://m3.test:8000');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('usa el Bearer original, solo headers permitidos y establece data.id', async () => {
    const { servicio, get } = crearServicio(200, {
      status: 'ok',
      data: {
        id: UUID_CUENTA,
        email: 'privado@example.test',
        displayName: 'Cuenta A',
        role: 'user',
      },
    });
    const request = {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'x-correlation-id': 'corr-m3-1',
        'x-user-id': 'usuario-suplantado',
        'x-owner-id': 'otro-propietario',
        cookie: 'sesion=privada',
      },
      user: { sub: 'identidad-previa-no-confiable' },
    };

    await expect(servicio.obtenerIdentidad(request)).resolves.toEqual({
      sub: UUID_CUENTA,
    });

    expect(get).toHaveBeenCalledExactlyOnceWith(
      'http://m3.test:8000/api/auth/me',
      expect.objectContaining({
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: 'application/json',
          'X-Correlation-Id': 'corr-m3-1',
        },
        timeout: 3000,
        maxRedirects: 0,
        withCredentials: false,
        responseType: 'json',
        validateStatus: expect.any(Function),
      }),
    );
    const [, options] = get.mock.calls[0];
    expect(options).not.toHaveProperty('data');
    expect(options.headers).not.toHaveProperty('Cookie');
    expect(options.headers).not.toHaveProperty('x-user-id');
    expect(options.headers).not.toHaveProperty('x-owner-id');
    expect(request.user).toEqual({ sub: UUID_CUENTA });
  });

  it('reutiliza la identidad verificada dentro de la misma petición', async () => {
    const { servicio, get } = crearServicio(200, {
      status: 'ok',
      data: { id: UUID_CUENTA },
    });
    const request = { headers: { authorization: `Bearer ${TOKEN}` } };

    await expect(servicio.validar(request)).resolves.toBe(true);
    await expect(servicio.obtenerIdentidad(request)).resolves.toEqual({
      sub: UUID_CUENTA,
    });
    expect(get).toHaveBeenCalledOnce();
  });

  it.each([undefined, '', 'Basic credencial', 'Bearer token con espacios'])(
    'responde 401 sin consultar M3 ante Authorization inválido (%s)',
    async (authorization) => {
      const { servicio, get } = crearServicio(200, {
        status: 'ok',
        data: { id: UUID_CUENTA },
      });
      const request = {
        headers: authorization ? { authorization } : {},
      };

      await expect(servicio.obtenerIdentidad(request)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('traduce un 401 de M3 a 401 sin propagar su cuerpo', async () => {
    const { servicio } = crearServicio(401, {
      detail: 'El token interno de M3 no debe llegar al cliente',
    });

    await expect(
      servicio.obtenerIdentidad({
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toMatchObject({
      status: 401,
      response: { error: 'UNAUTHORIZED', message: 'La sesión no es válida' },
    });
  });

  it('traduce un 403 de M3 a 403 para credenciales de servicio', async () => {
    const { servicio } = crearServicio(403, { detail: 'service token' });

    await expect(
      servicio.obtenerIdentidad({
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toMatchObject({
      status: 403,
      response: {
        error: 'UNAUTHORIZED',
        message: 'La credencial no corresponde a una cuenta de usuario',
      },
    });
  });

  it.each([
    ['estado inesperado', 302, { status: 'ok', data: { id: UUID_CUENTA } }],
    ['error de M3', 500, { detail: 'interno' }],
    ['sobre incorrecto', 200, { status: 'error', data: { id: UUID_CUENTA } }],
    ['sin data', 200, { status: 'ok' }],
    ['UUID no canónico', 200, { status: 'ok', data: { id: 'usuario-1' } }],
    [
      'UUID con mayúsculas',
      200,
      { status: 'ok', data: { id: UUID_CUENTA.toUpperCase() } },
    ],
  ])('responde 503 ante %s de M3', async (_caso, status, data) => {
    const { servicio } = crearServicio(status, data);

    await expect(
      servicio.obtenerIdentidad({
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('responde 503 si el transporte a M3 falla', async () => {
    const get = vi.fn().mockReturnValue(
      new Observable((subscriber) => {
        subscriber.error(new Error('ECONNREFUSED'));
      }),
    );
    const servicio = new SessionValidatorService({
      get,
    } as unknown as HttpService);

    await expect(
      servicio.obtenerIdentidad({
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('responde 503 si M3_AUTH_BASE_URL no está configurada', async () => {
    vi.stubEnv('M3_AUTH_BASE_URL', '');
    const { servicio, get } = crearServicio(200, {
      status: 'ok',
      data: { id: UUID_CUENTA },
    });

    await expect(
      servicio.obtenerIdentidad({
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(get).not.toHaveBeenCalled();
  });
});
