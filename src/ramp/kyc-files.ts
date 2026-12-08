/** O que a foto da pré-análise é (multipart `kind`). */
export const KYC_ANALYZE_KINDS = [
  'document',
  'passport',
  'selfie',
  'address_proof',
] as const;
export type KycAnalyzeKind = (typeof KYC_ANALYZE_KINDS)[number];

/** Arquivos do próprio cadastro que o app pode abrir pelo link temporário. */
export const KYC_FILE_ITEMS = [
  'document_front',
  'document_back',
  'selfie',
  'address_proof',
  'source_of_funds',
] as const;
export type KycFileItem = (typeof KYC_FILE_ITEMS)[number];
