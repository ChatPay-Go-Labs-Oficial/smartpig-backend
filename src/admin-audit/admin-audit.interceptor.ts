import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { from, Observable, throwError } from 'rxjs';
import { catchError, concatMap, switchMap } from 'rxjs/operators';
import { IS_ADMIN_ONLY_KEY } from '../auth/privy/admin-only.decorator';
import { AdminActionContext, adminActionContext } from './admin-audit.context';
import { AdminAuditService } from './admin-audit.service';

export const ADMIN_ACTOR_HEADER = 'x-admin-actor';
const MAX_ACTOR_CHARS = 100;
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Registra toda ação das rotas `@AdminOnly()` que mudam algo, num ponto só:
 * rota de administração nova já nasce registrada. Leituras não entram.
 *
 * O registro é gravado antes da ação; se não puder ser gravado, a ação não
 * acontece. Depois, ele é completado com o resultado (deu certo, ou o erro)
 * e com o antes e o depois que o serviço informar.
 *
 * Roda depois dos guards: pedido sem a chave de administração é recusado
 * antes de chegar aqui.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AdminAuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const adminOnly = this.reflector.getAllAndOverride<boolean>(
      IS_ADMIN_ONLY_KEY,
      [context.getHandler(), context.getClass()],
    );
    const request = context.switchToHttp().getRequest<Request>();
    if (!adminOnly || READ_METHODS.has(request.method)) return next.handle();

    const actor = readActor(request.headers[ADMIN_ACTOR_HEADER]);
    if (!actor) {
      return throwError(
        () =>
          new BadRequestException({
            statusCode: 400,
            code: 'ADMIN_ACTOR_REQUIRED',
            message: `Informe quem faz a mudança no cabeçalho ${ADMIN_ACTOR_HEADER}.`,
          }),
      );
    }

    const start = this.audit.start({
      actor,
      method: request.method,
      route: routeOf(request),
      params: (request.params ?? {}) as Record<string, string>,
      body: request.body as unknown,
    });

    return from(start).pipe(
      switchMap((actionId) => {
        const store: AdminActionContext = { actionId };
        // O handler roda dentro do contexto: a chamada e a assinatura
        // acontecem aqui, e o que vier depois de `await` herda o contexto.
        const handled = new Observable<unknown>((subscriber) =>
          adminActionContext.run(store, () =>
            next.handle().subscribe(subscriber),
          ),
        );
        return handled.pipe(
          concatMap(async (value) => {
            await this.audit.finish(store);
            return value;
          }),
          catchError((error: unknown) =>
            from(this.audit.finish(store, error)).pipe(
              switchMap(() => throwError(() => error)),
            ),
          ),
        );
      }),
    );
  }
}

/** Nome de quem faz: obrigatório, numa linha, até 100 caracteres. */
export function readActor(raw: string | string[] | undefined): string | null {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value || value.length > MAX_ACTOR_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

/** Rota no molde, com os parâmetros (`/admin/vaults/:id`). */
function routeOf(request: Request): string {
  const pattern = (request.route as { path?: unknown } | undefined)?.path;
  return typeof pattern === 'string' ? pattern : request.path;
}
