import type { EtherfuseAccount } from '@prisma/client';
import type {
  EtherfuseKyc,
  EtherfuseRequirement,
} from '../etherfuse-api/etherfuse-api.types';
import type { KycFix } from './kyc-rejection';
import {
  notStartedSituation,
  type KycMissingItem,
  type KycSituation,
} from './kyc-situation';

/**
 * Regras do cadastro da Etherfuse no México, sem Nest nem banco.
 *
 * A Etherfuse pede o cadastro em etapas e só aceita o que lista na hora (o
 * que chega antes é descartado): primeiro os dados pessoais (com o RFC e o
 * CURP), depois o documento, a profissão e a selfie, depois o comprovante de
 * endereço e por fim os termos dela. A selfie e os termos só a pessoa faz, na
 * tela da Etherfuse (`requiresLaunch`).
 */

/** O que o backend manda sozinho, quando a Etherfuse pede. */
export type EtherfuseSendItem =
  | 'personalData'
  | 'identityDocument'
  | 'proofOfAddress'
  | 'occupation';

const SENDABLE: ReadonlySet<string> = new Set<EtherfuseSendItem>([
  'personalData',
  'identityDocument',
  'proofOfAddress',
  'occupation',
]);

/** O que a pessoa faz na tela da Etherfuse. */
const SCREEN_ITEMS: ReadonlySet<string> = new Set([
  'selfie',
  'customerAgreement',
]);

/** Quando cada item foi mandado (coluna `sent`). */
export type SentMarks = Partial<
  Record<EtherfuseSendItem | 'organization', string>
>;

export function sentMarks(account: Pick<EtherfuseAccount, 'sent'>): SentMarks {
  const raw = account.sent;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export function requirementsOf(
  account: Pick<EtherfuseAccount, 'requirements'>,
): EtherfuseRequirement[] {
  return Array.isArray(account.requirements)
    ? (account.requirements as unknown as EtherfuseRequirement[])
    : [];
}

const open = (r: EtherfuseRequirement) =>
  r.status === 'pending' || r.status === 'actionRequired';

const settled = (r: EtherfuseRequirement) =>
  r.status === 'satisfied' || r.status === 'awaitingReview';

/**
 * O que mandar agora: o que a Etherfuse lista como pendente ou a corrigir e
 * ainda não foi mandado (um reenvio da pessoa apaga a marca do item). Logo
 * depois da criação, sem a lista, vão os dados pessoais.
 */
export function itemsToSend(
  kyc: Pick<EtherfuseKyc, 'requirements' | 'status'>,
  sent: SentMarks,
): EtherfuseSendItem[] {
  const requirements = kyc.requirements ?? [];
  if (requirements.length === 0) {
    return kyc.status === 'notStarted' && !sent.personalData
      ? ['personalData']
      : [];
  }
  return requirements
    .filter(
      (r) =>
        !r.requiresLaunch &&
        SENDABLE.has(r.type) &&
        open(r) &&
        !sent[r.type as EtherfuseSendItem],
    )
    .map((r) => r.type as EtherfuseSendItem);
}

/** O comprovante vai junto com o documento, se ainda não foi. */
export function sendAddressProofWithDocument(
  requirements: EtherfuseRequirement[],
  sent: SentMarks,
): boolean {
  if (sent.proofOfAddress) return false;
  const proof = requirements.find((r) => r.type === 'proofOfAddress');
  return !proof || open(proof);
}

/** Correção pedida pela Etherfuse, no formato neutro. */
function fixOf(type: string): KycFix | null {
  switch (type) {
    case 'personalData':
      // No México, é o nome ou o RFC que não confere com o SAT.
      return { item: 'taxId', reason: 'taxId' };
    case 'identityDocument':
      return { item: 'document', reason: 'resend', sides: 'both' };
    case 'proofOfAddress':
      return { item: 'addressProof', reason: 'addressProof' };
    case 'selfie':
      return { item: 'selfie', reason: 'resend' };
    case 'occupation':
      return { item: 'occupation', reason: 'resend' };
    default:
      return null;
  }
}

/**
 * A situação no formato neutro da 1c. Sem cadastro, `not_started` com tudo o
 * que vai ser pedido. Recusado vem antes do que falta, como na BlindPay.
 */
export function etherfuseSituation(
  account: EtherfuseAccount | null,
): KycSituation {
  const base: KycSituation = {
    ...notStartedSituation('MX'),
    provider: 'etherfuse',
  };
  if (!account) {
    return {
      ...base,
      missing: ['tax_id', 'occupation', 'address_proof', 'selfie'],
    };
  }

  const situation: KycSituation = {
    ...base,
    submittedAt: account.submittedAt?.toISOString() ?? null,
  };
  if (account.status === 'approved') {
    return { ...situation, status: 'approved' };
  }

  const requirements = requirementsOf(account);
  const toFix = requirements.filter((r) => r.status === 'actionRequired');
  if (account.status === 'denied' && !account.needsWork && toFix.length === 0) {
    return {
      ...situation,
      status: 'rejected',
      rejection: { type: 'final', reason: 'blocked' },
    };
  }
  // Logo depois da tela da Etherfuse, ela ainda manda `needsWork` com o motivo
  // antigo por alguns segundos, com tudo já satisfeito: é análise, não recusa.
  const staleNeedsWork =
    account.needsWork && requirements.length > 0 && requirements.every(settled);
  if (toFix.length > 0 || (account.needsWork && !staleNeedsWork)) {
    const fixes = toFix
      .map((r) => fixOf(r.type))
      .filter((f): f is KycFix => f !== null)
      .map((f) => (f.item === 'taxId' ? withSent(f, account) : f));
    return {
      ...situation,
      status: 'rejected',
      rejection: fixes.length > 0 ? { type: 'fix', fixes } : { type: 'redo' },
      canResubmit: true,
    };
  }

  const missing: KycMissingItem[] = [];
  if (!account.taxId) missing.push('tax_id');
  if (!account.occupationCode) missing.push('occupation');
  if (!account.addressProofUrl) missing.push('address_proof');
  if (requirements.some((r) => SCREEN_ITEMS.has(r.type) && open(r))) {
    missing.push('selfie');
  }
  if (missing.length > 0)
    return { ...situation, status: 'incomplete', missing };

  return { ...situation, status: 'in_review' };
}

/** O nome e o RFC enviados, para a tela de correção. */
function withSent(fix: KycFix, account: EtherfuseAccount): KycFix {
  if (!account.taxId || !account.firstName || !account.lastName) return fix;
  return {
    ...fix,
    sent: {
      firstName: account.firstName,
      lastName: account.lastName,
      taxId: account.taxId,
    },
  };
}

/** RFC de pessoa física: 4 letras, a data (AAMMDD) e 3 caracteres. */
const RFC_PERSON = /^[A-ZÑ&]{4}\d{6}[A-Z0-9]{3}$/;

export function normalizeRfc(value: string): string | null {
  const rfc = value.trim().toUpperCase().replace(/[\s-]/g, '');
  return RFC_PERSON.test(rfc) ? rfc : null;
}

/**
 * Nome no formato do SAT (a Receita do México): maiúsculas, sem acento, com o
 * Ñ. A Etherfuse compara o nome com o do SAT na análise.
 */
export function satName(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFC')
    .trim()
    .toUpperCase()
    .split('Ñ')
    .map((part) => part.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
    .join('Ñ')
    .replace(/\s+/g, ' ');
}

/** Nome corrigido no passo extra: letras, espaço, apóstrofo, ponto e hífen. */
const PERSON_NAME = /^\p{L}[\p{L}\p{M} '.-]*$/u;

export function normalizePersonName(value: string): string | null {
  const name = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  return name.length > 0 && name.length <= 100 && PERSON_NAME.test(name)
    ? name
    : null;
}

/** Nome da BlindPay em primeiro nome e sobrenomes, como a Etherfuse pede. */
export function splitName(
  first: string | null | undefined,
  last: string | null | undefined,
  full: string,
): { firstName: string; lastName: string } {
  if (first?.trim() && last?.trim()) {
    return { firstName: first.trim(), lastName: last.trim() };
  }
  const parts = full.trim().split(/\s+/);
  return {
    firstName: parts[0] ?? '',
    lastName: parts.slice(1).join(' '),
  };
}

/** Alfa-2 → alfa-3, só os países das rampas. */
const ALPHA3: Record<string, string> = {
  MX: 'MEX',
  BR: 'BRA',
  AR: 'ARG',
  CO: 'COL',
};

export function alpha3(country: string | null | undefined): string {
  const code = (country ?? '').trim().toUpperCase();
  return code.length === 3 ? code : (ALPHA3[code] ?? code);
}
