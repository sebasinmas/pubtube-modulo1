export interface RequestConIdentidadAutenticada {
  /** Contexto instalado por el adaptador de autenticación de confianza. */
  user?: { sub?: unknown };
}

export interface IdentidadAutenticada {
  sub: string;
}

export interface SessionValidator {
  // La capa de M4 verifica la sesión e instala request.user antes de llegar a M1.
  validar(request?: RequestConIdentidadAutenticada): Promise<true>;
  /** Obtiene el sub ya verificado por la capa de autenticación externa. */
  obtenerIdentidad(
    request?: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada>;
}
