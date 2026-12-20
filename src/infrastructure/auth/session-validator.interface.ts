export interface RequestConIdentidadAutenticada {
  /** Identidad local instalada únicamente tras validarla contra M3. */
  user?: { sub?: unknown };
  headers?: Record<string, string | string[] | undefined>;
}

export interface IdentidadAutenticada {
  sub: string;
}

export interface SessionValidator {
  /** Resuelve la identidad del Bearer consultando GET /api/auth/me en M3. */
  validar(request?: RequestConIdentidadAutenticada): Promise<true>;
  /** Devuelve la identidad de M3, cacheada durante la petición actual. */
  obtenerIdentidad(
    request?: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada>;
}
