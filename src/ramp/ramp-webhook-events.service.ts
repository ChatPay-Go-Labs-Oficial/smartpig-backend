import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../infra/prisma/prisma.service';

/** Aviso registrado e ainda por processar. `id` vazio: aviso sem id. */
export interface ClaimedWebhook {
  id: string | null;
}

/**
 * Avisos dos provedores de rampa, guardados pelo id do aviso. O provedor
 * entrega de novo quando não recebe resposta; o aviso já processado não é
 * processado outra vez.
 */
@Injectable()
export class RampWebhookEventsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Registra o aviso antes de processá-lo. Devolve `null` quando ele já foi
   * processado. Registrado e não processado (a tentativa anterior caiu no
   * meio) volta para ser processado de novo. Sem id (só no ambiente local,
   * sem o segredo), processa sem registro.
   */
  async claim(
    provider: string,
    eventId: string | undefined,
    eventType?: string,
    resourceId?: string,
  ): Promise<ClaimedWebhook | null> {
    if (!eventId) return { id: null };
    try {
      const row = await this.prisma.rampWebhookEvent.create({
        data: {
          provider,
          eventId,
          eventType: eventType ?? null,
          resourceId: resourceId ?? null,
        },
      });
      return { id: row.id };
    } catch (err) {
      if (
        !(err instanceof Prisma.PrismaClientKnownRequestError) ||
        err.code !== 'P2002'
      ) {
        throw err;
      }
      const existing = await this.prisma.rampWebhookEvent.findUnique({
        where: { provider_eventId: { provider, eventId } },
      });
      if (!existing) throw err;
      return existing.processedAt ? null : { id: existing.id };
    }
  }

  async markProcessed(claim: ClaimedWebhook): Promise<void> {
    if (!claim.id) return;
    await this.prisma.rampWebhookEvent.update({
      where: { id: claim.id },
      data: { processedAt: new Date() },
    });
  }
}
