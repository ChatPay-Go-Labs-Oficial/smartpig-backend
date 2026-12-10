import { HttpException, Injectable, Logger } from '@nestjs/common';
import { AdminAction, AdminActionOutcome, Prisma } from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';
import { AdminActionContext, adminActionContext } from './admin-audit.context';
import { ListAdminActionsDto } from './dto/list-admin-actions.dto';

/** Corpo maior que isso fica só com o tamanho. */
export const MAX_BODY_CHARS = 16_000;
const MAX_ERROR_MESSAGE_CHARS = 500;
const SECRET_KEY = /secret|password|token|api[-_]?key|private|seed|mnemonic/i;

export interface AdminActionStart {
  actor: string;
  method: string;
  route: string;
  params: Record<string, string>;
  body: unknown;
}

/**
 * Registro das ações de administração (`admin_actions`). O interceptador
 * grava o começo e o fim; os serviços que mudam um estado informam o antes e o
 * depois por `recordChange`.
 */
@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Grava o começo da ação e devolve o id do registro. */
  async start(entry: AdminActionStart): Promise<string> {
    const values = Object.values(entry.params ?? {}).filter(Boolean);
    const { id } = await this.prisma.adminAction.create({
      data: {
        actor: entry.actor,
        method: entry.method,
        route: entry.route,
        target: values.length > 0 ? values.join('/') : null,
        params: values.length > 0 ? entry.params : Prisma.DbNull,
        body: toJsonBody(entry.body),
      },
      select: { id: true },
    });
    return id;
  }

  /**
   * Completa o registro com o resultado. Não lança: a ação já aconteceu, e
   * um registro sem fim fica visível como tal (`outcome` vazio).
   */
  async finish(context: AdminActionContext, error?: unknown): Promise<void> {
    const data: Prisma.AdminActionUpdateInput = {
      outcome:
        error === undefined ? AdminActionOutcome.OK : AdminActionOutcome.ERROR,
      finishedAt: new Date(),
      ...(context.before !== undefined
        ? { before: toJson(context.before) }
        : {}),
      ...(context.after !== undefined ? { after: toJson(context.after) } : {}),
      ...(error === undefined ? {} : errorFields(error)),
    };
    const id = context.actionId;
    try {
      await this.prisma.adminAction.update({ where: { id }, data });
    } catch (err) {
      this.logger.error(
        `Registro ${id}: não foi possível gravar o resultado da ação`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  /**
   * O antes e o depois de um estado mudado pela ação em andamento. Fora de
   * uma ação de administração, não faz nada.
   */
  recordChange(before: unknown, after: unknown): void {
    const store = adminActionContext.getStore();
    if (!store) return;
    store.before = before;
    store.after = after;
  }

  /** Id do registro da ação em andamento, ou null fora de uma. */
  currentActionId(): string | null {
    return adminActionContext.getStore()?.actionId ?? null;
  }

  list(query: ListAdminActionsDto): Promise<AdminAction[]> {
    const createdAt: Prisma.DateTimeFilter = {};
    if (query.since) createdAt.gte = new Date(query.since);
    if (query.until) createdAt.lte = new Date(query.until);
    return this.prisma.adminAction.findMany({
      where: {
        ...(query.route ? { route: { contains: query.route } } : {}),
        ...(query.target ? { target: { contains: query.target } } : {}),
        ...(query.actor
          ? { actor: { contains: query.actor, mode: 'insensitive' } }
          : {}),
        ...(query.since || query.until ? { createdAt } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: query.limit ?? 50,
    });
  }
}

/** Corpo do pedido sem segredos e com tamanho limitado. */
export function toJsonBody(
  body: unknown,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (body === undefined || body === null) return Prisma.DbNull;
  if (typeof body === 'object' && Object.keys(body).length === 0) {
    return Prisma.DbNull;
  }
  const clean = redact(body);
  const text = JSON.stringify(clean) ?? '';
  if (text.length > MAX_BODY_CHARS) {
    return { truncated: true, chars: text.length };
  }
  return clean as Prisma.InputJsonValue;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, v]) => [
        key,
        SECRET_KEY.test(key) ? '[omitido]' : redact(v),
      ]),
    );
  }
  return value;
}

/** Decimal e Date viram texto, como na resposta da rota. */
function toJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

function errorFields(error: unknown) {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    const body =
      typeof response === 'object' && response !== null
        ? (response as { code?: unknown; message?: unknown })
        : { message: response };
    const raw = body.message;
    const message = Array.isArray(raw)
      ? raw.join('; ')
      : typeof raw === 'string'
        ? raw
        : error.message;
    return {
      errorStatus: error.getStatus(),
      errorCode: typeof body.code === 'string' ? body.code : null,
      errorMessage: message.slice(0, MAX_ERROR_MESSAGE_CHARS),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    errorStatus: 500,
    errorCode: null,
    errorMessage: message.slice(0, MAX_ERROR_MESSAGE_CHARS),
  };
}
