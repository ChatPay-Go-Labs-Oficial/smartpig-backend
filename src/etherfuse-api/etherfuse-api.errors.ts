import { isAxiosError } from 'axios';

/**
 * Erro da API da Etherfuse. A API nova responde no formato "problem details"
 * (RFC 9457): o tipo do erro vem no fim de `type`
 * (`https://docs.etherfuse.com/ramp/v2/errors/quote-expired`), e é por ele que
 * se decide. `detail` é texto em inglês da Etherfuse: vai para o log, nunca
 * para o app.
 */
export class EtherfuseApiError extends Error {
  constructor(
    /** Status HTTP; 0 quando a resposta nem chegou. */
    readonly status: number,
    /** Tipo do erro (`quote-expired`), ou `network` / `unknown`. */
    readonly slug: string,
    readonly detail: string,
    readonly extra: {
      minimumSourceAmount?: string;
      missing?: string[];
      instance?: string;
    } = {},
  ) {
    super(`Etherfuse ${status} ${slug}: ${detail}`);
    this.name = 'EtherfuseApiError';
  }

  /** Fora do ar, limite de chamadas ou credencial nossa: tentar de novo. */
  get transient(): boolean {
    return (
      this.status === 0 ||
      this.status === 401 ||
      this.status === 403 ||
      this.status === 429 ||
      this.status >= 500
    );
  }
}

interface ProblemBody {
  type?: string;
  title?: string;
  detail?: string;
  instance?: string;
  minimumSourceAmount?: string;
  missing?: string[];
}

export function toEtherfuseError(err: unknown): EtherfuseApiError {
  if (err instanceof EtherfuseApiError) return err;
  if (!isAxiosError(err)) {
    return new EtherfuseApiError(
      0,
      'unknown',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!err.response) {
    return new EtherfuseApiError(0, 'network', err.message);
  }
  const body = (err.response.data ?? {}) as ProblemBody;
  const slug =
    typeof body.type === 'string' && body.type.includes('/errors/')
      ? body.type.slice(body.type.lastIndexOf('/') + 1)
      : `http-${err.response.status}`;
  return new EtherfuseApiError(
    err.response.status,
    slug,
    body.detail ?? body.title ?? err.message,
    {
      minimumSourceAmount: body.minimumSourceAmount,
      missing: body.missing,
      instance: body.instance,
    },
  );
}
