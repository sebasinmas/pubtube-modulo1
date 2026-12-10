/** Línea de log estructurada (JSON) de la mensajería. */
export function lineaLog(
  accion: string,
  datos: Record<string, unknown> = {},
): string {
  return JSON.stringify({ accion, ...datos });
}

export function describirError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Espera `promesa` como máximo `ms`. Devuelve false si venció el plazo; los
 * rechazos de `promesa` cuentan como terminada.
 */
export async function esperarConLimite(
  promesa: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let temporizador: NodeJS.Timeout | undefined;
  const limite = new Promise<boolean>((resolve) => {
    temporizador = setTimeout(() => resolve(false), ms);
  });
  const terminada = promesa.then(
    () => true,
    () => true,
  );
  try {
    return await Promise.race([terminada, limite]);
  } finally {
    clearTimeout(temporizador);
  }
}
