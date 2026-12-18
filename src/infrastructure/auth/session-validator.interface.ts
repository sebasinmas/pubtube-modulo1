export interface RequestConIdentidadAutenticada {
  /** Contexto instalado por el adaptador de autenticación de confianza. */
  user?: { sub?: unknown };
}

export interface IdentidadAutenticada {
  sub: string;
}

export interface SessionValidator {
  // De momento se asume que las peticiónes que se reciben ya fueron validadas previamente
  validar(): Promise<true>;
  /** Obtiene el sub ya verificado por la capa de autenticación externa. */
  obtenerIdentidad(
    request?: RequestConIdentidadAutenticada,
  ): Promise<IdentidadAutenticada>;
}
