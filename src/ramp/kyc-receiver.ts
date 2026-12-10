import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { DEFAULT_RAMP_COUNTRY } from './ramp-rails';
import { getRampRail } from './ramp-rail-validation';

/**
 * Onde está o cadastro da conta no país. Cada conta tem no máximo um cadastro
 * por país.
 *
 * Sem país (rotas de hoje e o app das lojas, que só tem o Pix): o do Brasil,
 * se houver; senão, o único. Com cadastros em mais de um país e nenhum no
 * Brasil, o país passa a ser obrigatório. Sem cadastro nenhum, a chave não
 * acha nada e quem chama responde como hoje.
 */
export async function receiverWhere(
  prisma: Pick<Prisma.TransactionClient, 'blindPayReceiver'>,
  userId: string,
  country?: string | null,
): Promise<Prisma.BlindPayReceiverWhereUniqueInput> {
  if (country) {
    return {
      userId_country: { userId, country: getRampRail(country).country },
    };
  }
  const countries = (
    await prisma.blindPayReceiver.findMany({
      where: { userId },
      select: { country: true },
    })
  ).map((receiver) => receiver.country);
  if (countries.length > 1 && !countries.includes(DEFAULT_RAMP_COUNTRY)) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'KYC_COUNTRY_REQUIRED',
      message: 'Esta conta tem cadastro em mais de um país. Informe o país.',
    });
  }
  return {
    userId_country: {
      userId,
      country: countries.length === 1 ? countries[0] : DEFAULT_RAMP_COUNTRY,
    },
  };
}

/**
 * O cadastro das rotas de hoje do depósito e do saque (cotação e criação):
 * sempre o do Brasil. O app das lojas só sabe mostrar o Pix; os outros países
 * vão pelas rotas neutras, que pedem o país. Uma conta só com cadastro fora do
 * Brasil não acha cadastro aqui, como quem não tem nenhum.
 */
export function legacyReceiverWhere(
  prisma: Pick<Prisma.TransactionClient, 'blindPayReceiver'>,
  userId: string,
): Promise<Prisma.BlindPayReceiverWhereUniqueInput> {
  return receiverWhere(prisma, userId, DEFAULT_RAMP_COUNTRY);
}
