import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  RampAvailability,
  RampDirection,
  type RampRouteConfig,
} from '@prisma/client';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { PrismaService } from '../infra/prisma/prisma.service';
import {
  RAMP_COUNTRIES,
  RAMP_RAILS,
  findRampRail,
  type FiatCurrency,
  type PayinMethod,
  type PayoutMethod,
  type RampCountry,
  type RampRail,
} from './ramp-rails';
import { UpdateRampRouteConfigDto } from './dto/ramp-capabilities.dto';

/**
 * Barra o valor fora dos limites da rota (em centavos de dólar), nas rotas
 * novas e nas de hoje.
 */
export function assertRouteLimits(
  route: RampRouteConfig,
  usdCents: number,
): void {
  const usd = new Prisma.Decimal(usdCents).div(100);
  const details = {
    minUsd: route.minUsd.toFixed(2),
    maxUsd: route.maxUsd.toFixed(2),
  };
  if (usd.lessThan(route.minUsd)) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'RAMP_AMOUNT_BELOW_MIN',
      message: `O valor mínimo é US$ ${details.minUsd}.`,
      details,
    });
  }
  if (usd.greaterThan(route.maxUsd)) {
    throw new BadRequestException({
      statusCode: 400,
      code: 'RAMP_AMOUNT_ABOVE_MAX',
      message: `O valor máximo é US$ ${details.maxUsd}.`,
      details,
    });
  }
}

/** Provedores que atendem rotas de rampa. A Etherfuse, só no México. */
export const RAMP_PROVIDERS = ['blindpay', 'etherfuse'] as const;
export type RampProvider = (typeof RAMP_PROVIDERS)[number];

export interface RampRouteCapability {
  provider: RampProvider;
  /** Depósito: como a pessoa paga. Saque: como o dinheiro chega a ela. */
  method: PayinMethod | PayoutMethod;
  /** Já resolvido para a conta: ligado, ou restrito com ela na lista. */
  available: boolean;
  /** Limites por operação, em dólar, com duas casas ("10.00"). */
  minUsd: string;
  maxUsd: string;
  /** Cadastro que a rota exige. */
  kyc: { provider: RampProvider; level: 'standard' | 'enhanced' };
  /** Prazo típico até o dinheiro chegar, em minutos; `null`: não informado. */
  estimatedArrivalMinutes: number | null;
}

export interface RampCountryCapabilities {
  country: RampCountry;
  fiatCurrency: FiatCurrency;
  /** Valor em moeda local só em unidades inteiras (sem centavos). */
  wholeUnitOnly: boolean;
  deposit: RampRouteCapability[];
  withdraw: RampRouteCapability[];
}

/** Rota liberada para a conta? Sem linha de configuração, não. */
export function isRouteAvailable(
  config: Pick<RampRouteConfig, 'availability' | 'allowedUserIds'> | null,
  userId: string,
): boolean {
  if (!config) return false;
  switch (config.availability) {
    case RampAvailability.ENABLED:
      return true;
    case RampAvailability.RESTRICTED:
      return config.allowedUserIds.includes(userId);
    default:
      return false;
  }
}

function isRampProvider(value: string): value is RampProvider {
  return (RAMP_PROVIDERS as readonly string[]).includes(value);
}

function kycLevel(rail: RampRail): 'standard' | 'enhanced' {
  return rail.kyc.individualRequiresEnhanced ? 'enhanced' : 'standard';
}

/**
 * O que cada país oferece em depósito e saque, e para quem.
 *
 * A parte fixa vem do registry de rails; o estado e os limites, da tabela
 * `ramp_route_configs`, que o admin muda sem deploy nem versão nova do app.
 * Uma rota sem linha na tabela não existe.
 */
@Injectable()
export class RampCapabilitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  /** Todas as rotas configuradas, por país, com a disponibilidade da conta. */
  async listForUser(userId: string): Promise<RampCountryCapabilities[]> {
    const configs = await this.prisma.rampRouteConfig.findMany({
      orderBy: { provider: 'asc' },
    });

    return RAMP_COUNTRIES.map((country) => {
      const rail = RAMP_RAILS[country];
      const routes = (direction: RampDirection): RampRouteCapability[] =>
        configs
          .filter(
            (c) =>
              c.country === country &&
              c.direction === direction &&
              isRampProvider(c.provider),
          )
          .map((c) => ({
            provider: c.provider as RampProvider,
            method:
              direction === RampDirection.DEPOSIT
                ? rail.payinMethod
                : rail.payoutMethod,
            available: isRouteAvailable(c, userId),
            minUsd: c.minUsd.toFixed(2),
            maxUsd: c.maxUsd.toFixed(2),
            kyc: {
              provider: c.provider as RampProvider,
              level: kycLevel(rail),
            },
            estimatedArrivalMinutes: c.estimatedArrivalMinutes ?? null,
          }));

      return {
        country,
        fiatCurrency: rail.currency,
        wholeUnitOnly: rail.wholeUnitOnly,
        deposit: routes(RampDirection.DEPOSIT),
        withdraw: routes(RampDirection.WITHDRAW),
      };
    });
  }

  /**
   * Barra cotação e criação de depósito ou saque numa rota desligada, ou
   * restrita sem a conta na lista. O que já foi criado segue até o fim.
   * Devolve a configuração da rota, com os limites.
   */
  async assertAvailable(
    userId: string,
    country: string,
    direction: RampDirection,
    provider: RampProvider = 'blindpay',
  ): Promise<RampRouteConfig> {
    const config = await this.prisma.rampRouteConfig.findUnique({
      where: {
        country_direction_provider: { country, direction, provider },
      },
    });
    if (!isRouteAvailable(config, userId)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RAMP_ROUTE_UNAVAILABLE',
        message:
          direction === RampDirection.DEPOSIT
            ? 'Depósito indisponível para esta conta neste país.'
            : 'Saque indisponível para esta conta neste país.',
      });
    }
    return config as RampRouteConfig;
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  async listConfigs(): Promise<RampRouteConfig[]> {
    return this.prisma.rampRouteConfig.findMany({
      orderBy: [{ country: 'asc' }, { direction: 'asc' }, { provider: 'asc' }],
    });
  }

  /**
   * Muda estado, lista de contas ou limites de uma rota que já existe. A lista
   * enviada substitui a anterior; conta que não existe é recusada, para um
   * erro de digitação não virar acesso silenciosamente negado.
   */
  async updateConfig(
    countryParam: string,
    directionParam: string,
    providerParam: string,
    dto: UpdateRampRouteConfigDto,
  ): Promise<RampRouteConfig> {
    const rail = findRampRail(countryParam ?? '');
    if (!rail) {
      throw new BadRequestException(`País fora do registry: ${countryParam}`);
    }
    const direction = parseDirection(directionParam);
    const provider = providerParam?.trim().toLowerCase() ?? '';
    if (!isRampProvider(provider)) {
      throw new BadRequestException(`Provedor desconhecido: ${providerParam}`);
    }

    const where = {
      country_direction_provider: {
        country: rail.country,
        direction,
        provider,
      },
    };
    const current = await this.prisma.rampRouteConfig.findUnique({ where });
    if (!current) {
      throw new NotFoundException(
        `Rota ${rail.country}/${directionParam}/${provider} não configurada`,
      );
    }

    const minUsd =
      dto.minUsd != null ? new Prisma.Decimal(dto.minUsd) : current.minUsd;
    const maxUsd =
      dto.maxUsd != null ? new Prisma.Decimal(dto.maxUsd) : current.maxUsd;
    if (minUsd.greaterThan(maxUsd)) {
      throw new BadRequestException('minUsd não pode passar de maxUsd');
    }

    let allowedUserIds: string[] | undefined;
    if (dto.allowedUserIds) {
      allowedUserIds = [...new Set(dto.allowedUserIds.map((id) => id.trim()))];
      const found = await this.prisma.user.findMany({
        where: { id: { in: allowedUserIds } },
        select: { id: true },
      });
      const known = new Set(found.map((u) => u.id));
      const unknown = allowedUserIds.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'RAMP_ROUTE_UNKNOWN_USERS',
          message: 'Há contas que não existem na lista.',
          details: { unknownUserIds: unknown },
        });
      }
    }

    const updated = await this.prisma.rampRouteConfig.update({
      where,
      data: {
        ...(dto.availability ? { availability: dto.availability } : {}),
        ...(allowedUserIds ? { allowedUserIds } : {}),
        ...(dto.estimatedArrivalMinutes !== undefined
          ? { estimatedArrivalMinutes: dto.estimatedArrivalMinutes }
          : {}),
        minUsd,
        maxUsd,
      },
    });
    this.audit.recordChange(routeSnapshot(current), routeSnapshot(updated));
    return updated;
  }
}

/** O que a administração muda numa rota, para o antes e o depois do registro. */
function routeSnapshot(route: RampRouteConfig) {
  return {
    availability: route.availability,
    allowedUserIds: route.allowedUserIds,
    minUsd: route.minUsd.toString(),
    maxUsd: route.maxUsd.toString(),
    estimatedArrivalMinutes: route.estimatedArrivalMinutes,
  };
}

function parseDirection(raw: string): RampDirection {
  switch (raw?.trim().toLowerCase()) {
    case 'deposit':
      return RampDirection.DEPOSIT;
    case 'withdraw':
      return RampDirection.WITHDRAW;
    default:
      throw new BadRequestException(
        'direction deve ser "deposit" ou "withdraw"',
      );
  }
}
