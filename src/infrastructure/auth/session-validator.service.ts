import { HttpService } from '@nestjs/axios';
import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { lastValueFrom } from 'rxjs';
import type {
  IdentidadAutenticada,
  RequestConIdentidadAutenticada,
  SessionValidator,
} from './session-validator.interface.js';

const TIMEOUT_M3_AUTH_MS = 3000;
const UUID_CANONICO =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

@Injectable()
export class SessionValidatorService implements SessionValidator {
  private readonly identidadesPorPeticion = new WeakMap<
    object,
    Promise<IdentidadAutenticada>
  >();

  constructor(private readonly httpService: HttpService) {}

  async validar(request?: RequestConIdentidadAutenticada): Promise<true> {
    await this.obtenerIdentidad(request);
    return true;
  }

  obtenerIdentidad(
    request?: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada> {
    if (!request || typeof request !== 'object') {
      return Promise.reject(this.noAutorizado());
    }

    const identidadCacheada = this.identidadesPorPeticion.get(request);
    if (identidadCacheada) return identidadCacheada;

    const identidad = this.consultarIdentidadM3(request);
    this.identidadesPorPeticion.set(request, identidad);
    return identidad;
  }

  private async consultarIdentidadM3(
    request: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada> {
    const token = this.extraerBearer(request.headers?.authorization);
    if (!token) throw this.noAutorizado();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    const correlationId = request.headers?.['x-correlation-id'];
    if (typeof correlationId === 'string' && correlationId.trim().length > 0) {
      headers['X-Correlation-Id'] = correlationId;
    }

    let respuesta: { status: number; data: unknown };
    try {
      const { data, status } = await lastValueFrom(
        this.httpService.get<unknown>(this.urlPerfilM3(), {
          headers,
          timeout: TIMEOUT_M3_AUTH_MS,
          maxRedirects: 0,
          withCredentials: false,
          responseType: 'json',
          validateStatus: () => true,
        }),
      );
      respuesta = { status, data };
    } catch {
      throw this.m3NoDisponible();
    }

    if (respuesta.status === 401) throw this.noAutorizado();
    if (respuesta.status === 403) throw this.sinPermisoDeUsuario();
    if (respuesta.status !== 200) throw this.m3NoDisponible();

    const identidad = this.leerUuidDePerfil(respuesta.data);
    if (!identidad) throw this.m3NoDisponible();

    // Se instala solo después de validar la respuesta de M3. Nunca se usa
    // request.user ni una cabecera enviada por el cliente como fuente.
    request.user = { sub: identidad.sub };
    return identidad;
  }

  private extraerBearer(autorizacion: unknown): string | null {
    if (typeof autorizacion !== 'string') return null;
    const match = /^Bearer\s+([^\s]+)$/i.exec(autorizacion.trim());
    return match?.[1] ?? null;
  }

  private urlPerfilM3(): string {
    const origen = process.env.M3_AUTH_BASE_URL?.trim();
    if (!origen) throw this.m3NoDisponible();

    try {
      const url = new URL(origen);
      if (
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username.length > 0 ||
        url.password.length > 0 ||
        url.search.length > 0 ||
        url.hash.length > 0
      ) {
        throw new Error('Origen M3 inválido');
      }
      return new URL('/api/auth/me', url.origin).toString();
    } catch {
      throw this.m3NoDisponible();
    }
  }

  private leerUuidDePerfil(payload: unknown): IdentidadAutenticada | null {
    if (!this.esObjeto(payload) || payload.status !== 'ok') return null;
    if (!this.esObjeto(payload.data)) return null;
    const id = payload.data.id;
    if (typeof id !== 'string' || !UUID_CANONICO.test(id)) return null;
    return { sub: id };
  }

  private esObjeto(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private noAutorizado(): UnauthorizedException {
    return new UnauthorizedException({
      statusCode: 401,
      error: 'UNAUTHORIZED',
      message: 'La sesión no es válida',
    });
  }

  private sinPermisoDeUsuario(): ForbiddenException {
    return new ForbiddenException({
      statusCode: 403,
      error: 'UNAUTHORIZED',
      message: 'La credencial no corresponde a una cuenta de usuario',
    });
  }

  private m3NoDisponible(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      statusCode: 503,
      error: 'OAUTH_ERROR',
      message: 'No se pudo verificar la identidad de la cuenta',
    });
  }
}
