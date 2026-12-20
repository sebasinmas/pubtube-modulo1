import { Injectable, UnauthorizedException } from '@nestjs/common';
import type {
  IdentidadAutenticada,
  RequestConIdentidadAutenticada,
  SessionValidator,
} from './session-validator.interface.js';

// La capa externa autentica y establece request.user; este módulo no valida JWT.
@Injectable()
export class SessionValidatorService implements SessionValidator {
  async validar(request?: RequestConIdentidadAutenticada): Promise<true> {
    await this.obtenerIdentidad(request);
    return true;
  }

  obtenerIdentidad(
    request?: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada> {
    const sub = request?.user?.sub;
    if (typeof sub !== 'string' || sub.trim().length === 0) {
      return Promise.reject(
        new UnauthorizedException({
          statusCode: 401,
          error: 'UNAUTHORIZED',
          message: 'No se recibió una identidad de sesión verificada',
        }),
      );
    }

    return Promise.resolve({ sub });
  }
}
