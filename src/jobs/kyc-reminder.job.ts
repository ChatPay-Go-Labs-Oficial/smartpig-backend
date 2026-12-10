import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { RampKycService } from '../ramp/kyc.service';

/**
 * Lembrete do pedido de informação do cadastro: 3 dias antes do prazo, a
 * partir das 9h no fuso do país, se ainda não houver resposta (Figma 43y).
 * Roda de hora em hora; a regra e a chave do aviso ficam no serviço. Antes,
 * lê de novo o prazo dos pedidos abertos que ficaram sem ele.
 */
@Injectable()
export class KycReminderJob {
  private readonly logger = new Logger(KycReminderJob.name);
  private running = false;

  constructor(private readonly kyc: RampKycService) {}

  @Cron(CronExpression.EVERY_HOUR)
  async remind(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const filled = await this.kyc.fillMissingRfiDeadlines();
      if (filled > 0)
        this.logger.log(
          `Prazos do pedido de informação recuperados: ${filled}`,
        );
      const sent = await this.kyc.sendRfiReminders();
      if (sent > 0)
        this.logger.log(`Lembretes do pedido de informação: ${sent}`);
    } catch (err) {
      this.logger.error(
        `Lembretes do pedido de informação falharam: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.running = false;
    }
  }
}
