import { createHmac, timingSafeEqual } from 'crypto';
import canonicalize from 'canonicalize';

/**
 * Assinatura dos avisos da Etherfuse, pelo método da documentação
 * (docs.etherfuse.com, "Verifying Webhooks"): HMAC-SHA256 sobre o corpo no
 * formato canônico (RFC 8785), com o segredo da inscrição decodificado em
 * base64 de URL (`-` e `_`). O protótipo decodificava em base64 comum, e a
 * conta não fechava com segredo que tivesse `-` ou `_` (DT-30).
 *
 * Cada tipo de aviso tem a sua inscrição e o seu segredo.
 */
export function etherfuseSignature(body: unknown, secret: string): string {
  const canonical = canonicalize(body) ?? '';
  const key = Buffer.from(secret, 'base64url');
  return `sha256=${createHmac('sha256', key).update(canonical).digest('hex')}`;
}

export function isValidEtherfuseSignature(
  body: unknown,
  secret: string | undefined,
  header: string | string[] | undefined,
): boolean {
  if (!secret || typeof header !== 'string') return false;
  const expected = Buffer.from(etherfuseSignature(body, secret));
  const received = Buffer.from(header.trim());
  return (
    expected.length === received.length && timingSafeEqual(expected, received)
  );
}
