import { createPublicKey, generateKeyPairSync, verify } from 'crypto';
import {
  LAUNCH_TOKEN_TTL_SECONDS,
  launchJwks,
  signLaunchToken,
} from './etherfuse-launch-token';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const CLAIMS = {
  issuer: 'https://api.pigfi.test',
  audience: 'https://api.sand.etherfuse.com/auth/token',
  organizationId: 'org_1',
  email: 'pessoa@example.invalid',
  name: 'Carlos Ramirez Lopez',
};

function decode(part: string) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

describe('token da tela da selfie', () => {
  it('RS256 com o id da chave, conferido pela chave pública publicada', () => {
    const token = signLaunchToken(CLAIMS, PEM, 'pigfi-1', 1_800_000_000);
    const [header, payload, signature] = token.split('.');

    expect(decode(header)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'pigfi-1',
    });
    expect(decode(payload)).toMatchObject({
      iss: CLAIMS.issuer,
      sub: 'org_1',
      aud: CLAIMS.audience,
      scope: 'verification',
      email: CLAIMS.email,
      name: CLAIMS.name,
      iat: 1_800_000_000,
      exp: 1_800_000_000 + LAUNCH_TOKEN_TTL_SECONDS,
    });
    expect(decode(payload).jti).toEqual(expect.any(String));

    const jwks = launchJwks(PEM, 'pigfi-1');
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({
      kty: 'RSA',
      use: 'sig',
      alg: 'RS256',
      kid: 'pigfi-1',
    });
    const publicKey = createPublicKey({ key: jwks.keys[0], format: 'jwk' });
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it('cada token tem o seu id (uso único do lado da Etherfuse)', () => {
    const a = decode(signLaunchToken(CLAIMS, PEM, 'k').split('.')[1]);
    const b = decode(signLaunchToken(CLAIMS, PEM, 'k').split('.')[1]);
    expect(a.jti).not.toBe(b.jti);
  });

  it('aceita a chave em uma linha, com \\n escrito (variável de ambiente)', () => {
    const oneLine = PEM.replace(/\n/g, '\\n');
    const token = signLaunchToken(CLAIMS, oneLine, 'k');
    expect(token.split('.')).toHaveLength(3);
    expect(launchJwks(oneLine, 'k').keys[0].n).toBe(
      launchJwks(PEM, 'k').keys[0].n,
    );
    // A chave pública não leva nada da privada.
    expect(Object.keys(launchJwks(PEM, 'k').keys[0]).sort()).toEqual([
      'alg',
      'e',
      'kid',
      'kty',
      'n',
      'use',
    ]);
  });
});
