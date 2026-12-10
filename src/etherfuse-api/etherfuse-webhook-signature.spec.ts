import { createHmac } from 'crypto';
import {
  etherfuseSignature,
  isValidEtherfuseSignature,
} from './etherfuse-webhook-signature';

/** Segredo em base64 de URL, com `-` e `_` (o caso que o protótipo errava). */
const SECRET = 'q-_8Zr3Yw0vN1x7Lk2pQ9sT4uE6aB5cD-_fGhIjKlMo=';

const BODY = {
  event: 'orderUpdated',
  eventId: 'evt_1',
  occurredAt: '2026-12-08T18:00:00Z',
  order: { id: 'ord_1', status: 'completed', amount: 200.5 },
};

describe('assinatura dos avisos da Etherfuse', () => {
  it('HMAC-SHA256 do corpo canônico, com o segredo decodificado em base64 de URL', () => {
    // Corpo canônico (RFC 8785): chaves em ordem, sem espaços.
    const canonical =
      '{"event":"orderUpdated","eventId":"evt_1","occurredAt":"2026-12-08T18:00:00Z",' +
      '"order":{"amount":200.5,"id":"ord_1","status":"completed"}}';
    const key = Buffer.from(
      SECRET.replace(/-/g, '+').replace(/_/g, '/'),
      'base64',
    );
    const expected = `sha256=${createHmac('sha256', key).update(canonical).digest('hex')}`;

    expect(etherfuseSignature(BODY, SECRET)).toBe(expected);
  });

  it('a ordem das chaves no corpo não muda a assinatura', () => {
    const reordered = {
      order: { status: 'completed', amount: 200.5, id: 'ord_1' },
      occurredAt: BODY.occurredAt,
      eventId: 'evt_1',
      event: 'orderUpdated',
    };
    expect(etherfuseSignature(reordered, SECRET)).toBe(
      etherfuseSignature(BODY, SECRET),
    );
  });

  it('confere a assinatura certa e recusa as outras', () => {
    const header = etherfuseSignature(BODY, SECRET);

    expect(isValidEtherfuseSignature(BODY, SECRET, header)).toBe(true);
    expect(isValidEtherfuseSignature(BODY, SECRET, ` ${header} `)).toBe(true);
    expect(
      isValidEtherfuseSignature({ ...BODY, eventId: 'evt_2' }, SECRET, header),
    ).toBe(false);
    expect(isValidEtherfuseSignature(BODY, 'outro', header)).toBe(false);
    expect(isValidEtherfuseSignature(BODY, SECRET, 'sha256=00')).toBe(false);
  });

  it('sem segredo configurado ou sem cabeçalho, recusa', () => {
    const header = etherfuseSignature(BODY, SECRET);
    expect(isValidEtherfuseSignature(BODY, undefined, header)).toBe(false);
    expect(isValidEtherfuseSignature(BODY, '', header)).toBe(false);
    expect(isValidEtherfuseSignature(BODY, SECRET, undefined)).toBe(false);
    expect(isValidEtherfuseSignature(BODY, SECRET, [header, header])).toBe(
      false,
    );
  });
});
