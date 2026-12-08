import type { NotificationCopy } from '../notifications/notification-copy';
import type { PushLanguage } from '../notifications/push-language';
import type { KycFix } from './kyc-rejection';

/**
 * Textos dos avisos do cadastro (Figma 43x e 43y), por país e idioma.
 *
 * O Brasil em português é o do Figma. Os outros países tiram o "Pix"; o
 * espanhol segue o vocabulário do app ("registro", "depositar y retirar",
 * "tú"). Aprovados pelo Matheus em 08/12/2026. O nome do documento com o
 * artigo ("do RG", "de la INE") é o mesmo do app (`status.docOf`).
 */
export type KycNotificationType =
  | 'KYC_APPROVED'
  | 'KYC_ACTION_REQUIRED'
  | 'KYC_REJECTED'
  | 'KYC_INFO_REQUESTED'
  | 'KYC_INFO_REMINDER';

export interface KycCopyInput {
  country: string;
  /** Fuso do país, para a data do prazo. */
  timeZone: string;
  /** Ação necessária: o que reenviar. */
  fixes?: KycFix[];
  /** Tipo do documento do cadastro (ID_CARD, DRIVERS, PASSPORT, FOREIGN_ID). */
  docType?: string | null;
  /** Prazo do pedido de informação. */
  deadline?: Date | null;
}

type DocNames = Record<string, string>;

/** O documento com o artigo, por país; sem tipo conhecido, "do documento". */
const DOC_OF: Record<PushLanguage, Record<string, DocNames>> = {
  'pt-BR': {
    BR: {
      ID_CARD: 'do RG',
      DRIVERS: 'da CNH',
      PASSPORT: 'do passaporte',
      FOREIGN_ID: 'da cédula de estrangeiro',
    },
    MX: {
      ID_CARD: 'da INE',
      DRIVERS: 'da carteira de motorista',
      PASSPORT: 'do passaporte',
    },
    AR: {
      ID_CARD: 'do DNI',
      DRIVERS: 'da carteira de motorista',
      PASSPORT: 'do passaporte',
    },
    CO: {
      ID_CARD: 'da cédula',
      FOREIGN_ID: 'da cédula de estrangeiro',
      PASSPORT: 'do passaporte',
    },
  },
  es: {
    BR: {
      ID_CARD: 'del RG',
      DRIVERS: 'de la CNH',
      PASSPORT: 'del pasaporte',
      FOREIGN_ID: 'de la cédula de extranjería',
    },
    MX: {
      ID_CARD: 'de la INE',
      DRIVERS: 'de la licencia de conducir',
      PASSPORT: 'del pasaporte',
    },
    AR: {
      ID_CARD: 'del DNI',
      DRIVERS: 'de la licencia de conducir',
      PASSPORT: 'del pasaporte',
    },
    CO: {
      ID_CARD: 'de la cédula',
      FOREIGN_ID: 'de la cédula de extranjería',
      PASSPORT: 'del pasaporte',
    },
  },
};

const UNKNOWN_DOC: Record<PushLanguage, string> = {
  'pt-BR': 'do documento',
  es: 'del documento',
};

/** O número fiscal com o artigo, por país (o mesmo nome do app). */
const TAX_ID: Record<PushLanguage, Record<string, string>> = {
  'pt-BR': {
    BR: 'o CPF',
    MX: 'a CURP',
    AR: 'o CUIL',
    CO: 'o número da cédula',
  },
  es: {
    BR: 'el CPF',
    MX: 'la CURP',
    AR: 'el CUIL',
    CO: 'el número de cédula',
  },
};

interface Texts {
  approved: (pix: boolean) => NotificationCopy;
  actionTitle: (pix: boolean) => string;
  rejected: (pix: boolean) => NotificationCopy;
  infoTitle: string;
  reminderTitle: string;
  infoBody: (date: string | null) => string;
  fix: {
    front: (doc: string) => string;
    back: (doc: string) => string;
    both: (doc: string) => string;
    passport: string;
    selfie: string;
    taxId: (taxId: string) => string;
    addressProof: string;
    many: string;
  };
}

const TEXTS: Record<PushLanguage, Texts> = {
  'pt-BR': {
    approved: (pix) =>
      pix
        ? {
            title: 'Cadastro Pix aprovado',
            body: 'Você já pode depositar e sacar pelo Pix.',
          }
        : {
            title: 'Cadastro aprovado',
            body: 'Você já pode depositar e sacar.',
          },
    actionTitle: (pix) =>
      pix ? 'Cadastro Pix: ação necessária' : 'Cadastro: ação necessária',
    rejected: (pix) => ({
      title: pix ? 'Cadastro Pix não aprovado' : 'Cadastro não aprovado',
      body: 'Toque para ver os detalhes.',
    }),
    infoTitle: 'Informações adicionais necessárias',
    reminderTitle: 'Prazo de resposta: 3 dias',
    infoBody: (date) =>
      date
        ? `Envie as informações solicitadas até ${date}.`
        : 'Envie as informações solicitadas.',
    fix: {
      front: (doc) => `É necessário enviar uma nova foto da frente ${doc}.`,
      back: (doc) => `É necessário enviar uma nova foto do verso ${doc}.`,
      both: (doc) =>
        `É necessário enviar novas fotos da frente e do verso ${doc}.`,
      passport: 'É necessário enviar uma nova foto do passaporte.',
      selfie: 'É necessário enviar uma nova selfie.',
      taxId: (taxId) => `É necessário corrigir ${taxId}.`,
      addressProof: 'É necessário enviar um novo comprovante de endereço.',
      many: 'É necessário reenviar alguns itens do cadastro.',
    },
  },
  es: {
    approved: (pix) =>
      pix
        ? {
            title: 'Registro Pix aprobado',
            body: 'Ya puedes depositar y retirar por Pix.',
          }
        : {
            title: 'Registro aprobado',
            body: 'Ya puedes depositar y retirar.',
          },
    actionTitle: (pix) =>
      pix ? 'Registro Pix: acción necesaria' : 'Registro: acción necesaria',
    rejected: (pix) => ({
      title: pix ? 'Registro Pix no aprobado' : 'Registro no aprobado',
      body: 'Toca para ver los detalles.',
    }),
    infoTitle: 'Información adicional necesaria',
    reminderTitle: 'Plazo de respuesta: 3 días',
    infoBody: (date) =>
      date
        ? `Envía la información solicitada antes del ${date}.`
        : 'Envía la información solicitada.',
    fix: {
      front: (doc) => `Es necesario enviar una nueva foto del frente ${doc}.`,
      back: (doc) => `Es necesario enviar una nueva foto del reverso ${doc}.`,
      both: (doc) =>
        `Es necesario enviar nuevas fotos del frente y del reverso ${doc}.`,
      passport: 'Es necesario enviar una nueva foto del pasaporte.',
      selfie: 'Es necesario enviar una nueva selfie.',
      taxId: (taxId) => `Es necesario corregir ${taxId}.`,
      addressProof: 'Es necesario enviar un nuevo comprobante de domicilio.',
      many: 'Es necesario reenviar algunos elementos del registro.',
    },
  },
};

/** "26/12": dia e mês no fuso do país, iguais nos dois idiomas. */
export function formatDeadline(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: '2-digit',
    timeZone,
  }).formatToParts(date);
  const day = parts.find((p) => p.type === 'day')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  return `${day}/${month}`;
}

function fixBody(
  fixes: KycFix[] | undefined,
  input: KycCopyInput,
  language: PushLanguage,
): string {
  const t = TEXTS[language].fix;
  if (!fixes || fixes.length !== 1) return t.many;
  const [fix] = fixes;
  switch (fix.item) {
    case 'selfie':
      return t.selfie;
    case 'addressProof':
      return t.addressProof;
    case 'taxId': {
      const taxId = TAX_ID[language][input.country];
      return taxId ? t.taxId(taxId) : t.many;
    }
    case 'document': {
      if (input.docType === 'PASSPORT') return t.passport;
      const doc =
        (input.docType && DOC_OF[language][input.country]?.[input.docType]) ||
        UNKNOWN_DOC[language];
      if (fix.sides === 'front') return t.front(doc);
      if (fix.sides === 'back') return t.back(doc);
      return t.both(doc);
    }
    // Só no cadastro da Etherfuse, que não manda notificação (peça 1d).
    case 'occupation':
      return t.many;
  }
}

export function kycNotificationCopy(
  type: KycNotificationType,
  input: KycCopyInput,
  language: PushLanguage,
): NotificationCopy {
  const t = TEXTS[language];
  const pix = input.country === 'BR';
  const date = input.deadline
    ? formatDeadline(input.deadline, input.timeZone)
    : null;
  switch (type) {
    case 'KYC_APPROVED':
      return t.approved(pix);
    case 'KYC_ACTION_REQUIRED':
      return {
        title: t.actionTitle(pix),
        body: fixBody(input.fixes, input, language),
      };
    case 'KYC_REJECTED':
      return t.rejected(pix);
    case 'KYC_INFO_REQUESTED':
      return { title: t.infoTitle, body: t.infoBody(date) };
    case 'KYC_INFO_REMINDER':
      return { title: t.reminderTitle, body: t.infoBody(date) };
  }
}
