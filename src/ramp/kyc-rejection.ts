/**
 * O que fazer com uma recusa do cadastro, lido dos avisos que a BlindPay manda
 * com ela (`kyc_warnings` ou `fraud_warnings`). Cada aviso traz um `code` e uma
 * `message` em inglês; só o código decide.
 *
 * Mesma regra do app (`lib/kyc/rejection.ts`), com os mesmos códigos: o app a
 * usa na tela "Sua verificação" e o backend no aviso de "ação necessária".
 * Quando a rota neutra do cadastro existir, o app passa a lê-la daqui.
 *
 * Os códigos seguem a lista do fornecedor de verificação da BlindPay (AiPrise,
 * docs.aiprise.com/docs/warnings-and-error-codes). A BlindPay também publica
 * motivos com nome legível ("Document corners cut off",
 * blindpay.com/docs/kb/rejection-reasons): entram no mesmo formato
 * (DOCUMENT_CORNERS_CUT_OFF), caso venham no código.
 *
 * - `fix`: só alguns itens precisam ser reenviados.
 * - `final`: fraude, adulteração, sanções ou cadastro duplicado. Sem reenvio.
 * - `unknown`: sem aviso, ou com algum aviso fora da lista: o cadastro inteiro
 *   é revisto e reenviado.
 */
export type KycRejection =
  | { type: 'fix'; fixes: KycFix[] }
  | { type: 'final'; reason: KycFinalReason }
  | { type: 'unknown' };

export type KycFinalReason = 'duplicate' | 'blocked';

/** O que é reenviado. A profissão só na Etherfuse. */
export type KycFixItem =
  | 'document'
  | 'selfie'
  | 'taxId'
  | 'addressProof'
  | 'occupation';

/**
 * Lados do documento a fotografar de novo. O aviso quase nunca diz qual lado
 * teve o problema: sem isso, vão os dois (o passaporte só tem um).
 */
export type KycDocSides = 'front' | 'back' | 'both';

export type KycFixReason =
  // Documento.
  | 'corners'
  | 'legibility'
  | 'glare'
  | 'expired'
  | 'sides'
  | 'order'
  | 'original'
  | 'wrongType'
  | 'otherDocument'
  // Selfie.
  | 'selfieQuality'
  | 'selfieFraming'
  | 'selfieCovered'
  | 'selfieFace'
  | 'selfieMatch'
  | 'selfieLive'
  // Número fiscal e comprovante de endereço.
  | 'taxId'
  | 'addressProof'
  // O provedor pede de novo sem dizer o motivo (Etherfuse).
  | 'resend';

export interface KycFix {
  item: KycFixItem;
  reason: KycFixReason;
  /** Só no documento. */
  sides?: KycDocSides;
  /**
   * Só no RFC da Etherfuse: o nome e o RFC enviados, para a pessoa conferir e
   * corrigir. Os sobrenomes vêm juntos em `lastName`.
   */
  sent?: { firstName: string; lastName: string; taxId: string };
}

type Rule =
  | { kind: 'fix'; item: KycFixItem; reason: KycFixReason; sides?: KycDocSides }
  | { kind: 'final'; reason: KycFinalReason }
  | { kind: 'ignore' };

const doc = (reason: KycFixReason, sides: KycDocSides = 'both'): Rule => ({
  kind: 'fix',
  item: 'document',
  reason,
  sides,
});
const selfie = (reason: KycFixReason): Rule => ({
  kind: 'fix',
  item: 'selfie',
  reason,
});
const taxId: Rule = { kind: 'fix', item: 'taxId', reason: 'taxId' };
const addressProof: Rule = {
  kind: 'fix',
  item: 'addressProof',
  reason: 'addressProof',
};
const blocked: Rule = { kind: 'final', reason: 'blocked' };
const ignore: Rule = { kind: 'ignore' };

/**
 * Código → o que fazer. Os avisos só informativos (a AiPrise os aprova por
 * padrão: VPN, campos opcionais ausentes, tentativas anteriores) não mudam
 * nada; eles vêm junto de outros avisos. Tentativa anterior e documento já
 * visto não contam como duplicado: o próprio reenvio os gera.
 */
const RULES: Record<string, Rule> = {
  // Documento: foto.
  DOCUMENT_CROPPED: doc('corners'),
  DOCUMENT_CORNERS_CUT_OFF: doc('corners'),
  IMAGE_TOO_BLURRY: doc('legibility'),
  IMAGE_TOO_SMALL: doc('legibility'),
  UNREADABLE_DOCUMENT: doc('legibility'),
  UNABLE_TO_EXTRACT_DATA: doc('legibility'),
  INVALID_DOCUMENT_DETAILS: doc('legibility'),
  MISSING_DOCUMENT_NUMBER: doc('legibility'),
  MISSING_EXPIRY_DATE: doc('legibility'),
  MISSING_ISSUE_DATE: doc('legibility'),
  MISSING_NAME: doc('legibility'),
  CHECK_DIGIT_FAILED: doc('legibility'),
  INVALID_PERSONAL_NUMBER: doc('legibility'),
  DOCUMENT_DAMAGED: doc('legibility'),
  DOCUMENT_FACE_NOT_FOUND: doc('legibility'),
  BLACK_WHITE_DOCUMENT: doc('legibility'),
  DOCUMENT_NOT_READABLE: doc('legibility'),
  DOCUMENT_PHOTO_WITH_LOW_QUALITY: doc('legibility'),
  GLARE_DETECTED: doc('glare'),
  DOCUMENT_EXPIRED: doc('expired'),
  EXPIRED: doc('expired'),
  DOCUMENT_FRONT_MISSING: doc('sides', 'front'),
  DOCUMENT_BACK_MISSING: doc('sides', 'back'),
  DOCUMENT_FRONT_OR_BACK_MISSING: doc('sides'),
  DOCUMENT_NOT_FOUND: doc('sides'),
  DOCUMENT_SIDES: doc('sides'),
  DOCUMENT_FRONT_BACK_MISMATCH: doc('order'),
  INCORRECT_DOCUMENT_ORDER: doc('order'),
  PRINTOUT_DETECTED: doc('original'),
  SCREEN_DETECTED: doc('original'),
  DOCUMENT_PHOTO_OF_PHOTO: doc('original'),
  DOCUMENT_CONVERTED_TO_IMAGE: doc('original'),
  PHOTOCOPY: doc('original'),
  DOCUMENT_TYPE_MISMATCH: doc('wrongType'),
  WRONG_DOCUMENT_TYPE_SELECTED: doc('wrongType'),
  MULTIPLE_IDENTITY_DOCUMENTS_SUBMITTED: doc('wrongType'),
  UNRECOGNIZED_DOCUMENT: doc('otherDocument'),
  ID_NOT_ALLOWED: doc('otherDocument'),
  ID_COUNTRY_MISMATCH: doc('otherDocument'),
  FEATURE_VERIFICATION_FAILED: doc('otherDocument'),
  ALTERNATIVE_ID_DOCUMENT_REQUIRED: doc('otherDocument'),

  // Selfie.
  FACE_BLUR: selfie('selfieQuality'),
  LOW_QUALITY_SELFIE: selfie('selfieQuality'),
  FACE_CROPPED: selfie('selfieFraming'),
  FACE_TOO_CLOSE: selfie('selfieFraming'),
  FACE_TOO_SMALL: selfie('selfieFraming'),
  FACE_ANGLE_TOO_LARGE: selfie('selfieFraming'),
  FACE_LIVENESS_TOO_FAR_FROM_CAMERA: selfie('selfieFraming'),
  FACE_COVERED: selfie('selfieCovered'),
  FACE_NOT_FOUND: selfie('selfieFace'),
  MULTIPLE_FACES: selfie('selfieFace'),
  LOOKUP_FACE_NOT_FOUND: selfie('selfieFace'),
  FACE_MISMATCH: selfie('selfieMatch'),
  LOW_FACE_SIMILARITY: selfie('selfieMatch'),
  FACE_NOT_LIVE: selfie('selfieLive'),
  FACE_PHOTO_OF_PHOTO: selfie('selfieLive'),
  FACE_LIVENESS_REVIEW_REQUIRED: selfie('selfieLive'),
  LIVE_SELFIE: selfie('selfieLive'),

  // Número fiscal.
  INVALID_ID_NUMBER_SUPPLIED: taxId,
  ID_NUMBER_NOT_VERIFIED: taxId,
  INVALID_TAX_ID: taxId,

  // Comprovante de endereço (só na Colômbia; nos outros países, `unknown`).
  ADDRESS_DOCUMENT_ADDRESS_MISMATCH: addressProof,
  ADDRESS_DOCUMENT_DOCUMENT_EXPIRED: addressProof,
  ADDRESS_DOCUMENT_MISSING_ADDRESS: addressProof,
  ADDRESS_DOCUMENT_MISSING_NAME: addressProof,
  ADDRESS_DOCUMENT_NAME_VERIFICATION_FAILED: addressProof,
  ADDRESS_DOCUMENT_UNRECOGNIZED_DOCUMENT: addressProof,
  ADDRESS_DOCUMENT_DOCUMENT_NOT_ISSUED_RECENTLY: addressProof,
  INCORRECT_PROOF_OF_ADDRESS_DOCUMENT_POA: addressProof,

  // Sem reenvio: duplicado.
  DUPLICATED: { kind: 'final', reason: 'duplicate' },

  // Sem reenvio: fraude, adulteração, sanções e decisão de compliance.
  DOCUMENT_TAMPERED: blocked,
  FAKE_ID: blocked,
  TEXT_FORGERY: blocked,
  IMAGE_FORGED_EDITED: blocked,
  ARTIFICIAL_IMAGE: blocked,
  ARTIFICIAL_TEXT: blocked,
  DOCUMENT_FOUND_ON_INTERNET: blocked,
  FACE_DEEPFAKE: blocked,
  FACE_EDITED: blocked,
  SELFIE_VIDEO_FRAUD: blocked,
  VIDEO_INJECTION_DETECTED: blocked,
  VIRTUAL_CAMERA_DETECTED: blocked,
  SUSPICIOUS_USER_BEHAVIOUR: blocked,
  AML_MATCH: blocked,
  BACKGROUND_CHECK_ALERT: blocked,
  AGE_UNDER_18: blocked,
  COMPLIANCE_VERIFICATION: blocked,
  PROHIBITED_ACTIVITIES: blocked,
  REGULATORY_REJECTIONS: blocked,
  TEST_ONBOARDING: blocked,
  NESTED: blocked,
  COMMERCIAL: blocked,
  REVERSAL_PAYMENTS: blocked,

  // Só informativos.
  DOCUMENT_MINOR_DIGITAL_ARTIFACTS: ignore,
  DOCUMENT_TOO_FAR: ignore,
  MISSING_DOCUMENT_DETAILS: ignore,
  EXPIRY_AND_ISSUE_DATE_MISSING: ignore,
  EXPIRY_DATE_MISSING_USING_ISSUE_DATE: ignore,
  MRZ_DATA_MISMATCH: ignore,
  UNABLE_TO_EXTRACT_DOCUMENT_METADATA: ignore,
  ID_PREVIOUSLY_ATTEMPTED: ignore,
  ID_PREVIOUSLY_SEEN: ignore,
  ID_TYPE_MISMATCH: ignore,
  MISSING_BIRTH_DATE: ignore,
  MISSING_GENDER: ignore,
  MISSING_NATIONALITY: ignore,
  MISSING_PERSONAL_NUMBER: ignore,
  FACE_AGE_MISMATCH: ignore,
  FACE_IDENTICAL: ignore,
  FACE_PREVIOUSLY_ONBOARDED: ignore,
  SELFIE_VIDEO_MISSING: ignore,
  ADDRESS_DOCUMENTS_NOT_SAME: ignore,
  MISSING_ADDRESS: ignore,
  MISSING_POSTCODE: ignore,
  PO_BOX_DETECTED: ignore,
  GEOLOCATION_MISMATCH: ignore,
  EMAIL_ADDRESS_MISMATCH: ignore,
  PHONE_NUMBER_MISMATCH: ignore,
  BOT_DETECTED: ignore,
  BROWSER_PREVIOUSLY_ATTEMPTED: ignore,
  IP_ADDRESS_PREVIOUSLY_ATTEMPTED: ignore,
  TOR_DETECTED: ignore,
  VPN_DETECTED: ignore,
  PRIVACY_SETTINGS_BLOCKED: ignore,
};

/** "Document corners cut off" → DOCUMENT_CORNERS_CUT_OFF. */
function normalizeCode(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Os códigos dos avisos, em qualquer formato que a BlindPay mande (lista, um só, texto). */
function warningCodes(warnings: unknown): string[] {
  const list = Array.isArray(warnings)
    ? (warnings as unknown[])
    : warnings == null
      ? []
      : [warnings];
  const codes: string[] = [];
  for (const entry of list) {
    if (typeof entry === 'string') {
      if (entry.trim()) codes.push(normalizeCode(entry));
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    // Só o código decide; a mensagem, em inglês, fica de fora: código
    // desconhecido, ou sem código, vira `unknown`.
    codes.push(
      typeof record.code === 'string' ? normalizeCode(record.code) : '',
    );
  }
  return codes;
}

const ITEM_ORDER: readonly KycFixItem[] = [
  'document',
  'selfie',
  'taxId',
  'addressProof',
];

/** Junta os lados pedidos do documento: frente e verso em avisos separados viram os dois. */
function mergeSides(a: KycDocSides, b: KycDocSides): KycDocSides {
  return a === b ? a : 'both';
}

/**
 * O motivo da recusa a partir dos avisos. `country`: o comprovante de endereço
 * só existe no cadastro da Colômbia.
 */
export function kycRejectionOf(
  warnings: unknown,
  country: string,
): KycRejection {
  const codes = warningCodes(warnings);
  if (codes.length === 0) return { type: 'unknown' };

  let final: KycFinalReason | null = null;
  let unknown = false;
  const fixes = new Map<KycFixItem, KycFix>();

  for (const code of codes) {
    const rule = RULES[code];
    if (!rule) {
      unknown = true;
      continue;
    }
    if (rule.kind === 'ignore') continue;
    if (rule.kind === 'final') {
      // O duplicado tem texto próprio; o resto, o texto geral.
      if (final !== 'duplicate') final = rule.reason;
      continue;
    }
    if (rule.item === 'addressProof' && country !== 'CO') {
      unknown = true;
      continue;
    }
    const current = fixes.get(rule.item);
    if (!current) {
      fixes.set(rule.item, {
        item: rule.item,
        reason: rule.reason,
        ...(rule.sides ? { sides: rule.sides } : {}),
      });
    } else if (current.sides && rule.sides) {
      // O primeiro motivo fica; os lados somam.
      current.sides = mergeSides(current.sides, rule.sides);
    }
  }

  if (final) return { type: 'final', reason: final };
  if (unknown || fixes.size === 0) return { type: 'unknown' };
  return {
    type: 'fix',
    fixes: ITEM_ORDER.flatMap((item) => {
      const fix = fixes.get(item);
      return fix ? [fix] : [];
    }),
  };
}
