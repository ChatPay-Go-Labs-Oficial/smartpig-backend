import { createPrivateKey, createPublicKey, randomUUID, sign } from 'crypto';

/**
 * Token que abre a tela de verificação da Etherfuse (selfie e termos) para
 * uma pessoa: um JWT RS256 assinado com a chave do PigFi. A parte pública fica
 * numa rota pública (JWKS), registrada no painel da Etherfuse com o emissor.
 *
 * Validade de 5 minutos, sem folga de relógio do lado da Etherfuse. A
 * documentação: docs.etherfuse.com, "JWT Authentication" e "User Launch Flows".
 */
export interface LaunchTokenClaims {
  issuer: string;
  /** Endereço da API da Etherfuse que troca o token (`.../auth/token`). */
  audience: string;
  /** Id do cliente na Etherfuse. */
  organizationId: string;
  email: string;
  name: string;
}

export const LAUNCH_TOKEN_TTL_SECONDS = 300;

export function signLaunchToken(
  claims: LaunchTokenClaims,
  privateKeyPem: string,
  keyId: string,
  now = Math.floor(Date.now() / 1000),
): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: keyId };
  const payload = {
    iss: claims.issuer,
    sub: claims.organizationId,
    aud: claims.audience,
    scope: 'verification',
    jti: randomUUID(),
    email: claims.email,
    name: claims.name,
    iat: now,
    exp: now + LAUNCH_TOKEN_TTL_SECONDS,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = sign('RSA-SHA256', Buffer.from(input), {
    key: createPrivateKey(normalizePem(privateKeyPem)),
  });
  return `${input}.${signature.toString('base64url')}`;
}

/** A chave pública no formato que a Etherfuse lê (JWKS). */
export function launchJwks(privateKeyPem: string, keyId: string) {
  const jwk = createPublicKey(
    createPrivateKey(normalizePem(privateKeyPem)),
  ).export({ format: 'jwk' }) as { n: string; e: string; kty: string };
  return {
    keys: [
      {
        kty: jwk.kty,
        use: 'sig',
        alg: 'RS256',
        kid: keyId,
        n: jwk.n,
        e: jwk.e,
      },
    ],
  };
}

/** Variável de ambiente com a chave em uma linha, com `\n` escrito. */
function normalizePem(pem: string): string {
  return pem.includes('\\n') ? pem.replace(/\\n/g, '\n') : pem;
}

function b64url(text: string): string {
  return Buffer.from(text).toString('base64url');
}
