/**
 * Idiomas do app (`lib/i18n/languages.ts` no app). O app manda o idioma ao
 * registrar o aparelho; os avisos que têm texto por idioma o usam. Sem idioma
 * conhecido, português.
 */
export const PUSH_LANGUAGES = ['pt-BR', 'es'] as const;
export type PushLanguage = (typeof PUSH_LANGUAGES)[number];
export const DEFAULT_PUSH_LANGUAGE: PushLanguage = 'pt-BR';

export function toPushLanguage(value: string | null | undefined): PushLanguage {
  return (PUSH_LANGUAGES as readonly string[]).includes(value ?? '')
    ? (value as PushLanguage)
    : DEFAULT_PUSH_LANGUAGE;
}
