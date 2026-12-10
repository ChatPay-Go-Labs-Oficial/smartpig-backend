import { kycRejectionOf } from './kyc-rejection';

const w = (...codes: string[]) => codes.map((code) => ({ code, message: 'x' }));

describe('kycRejectionOf', () => {
  it('sem aviso: desconhecida', () => {
    expect(kycRejectionOf(null, 'BR')).toEqual({ type: 'unknown' });
    expect(kycRejectionOf(undefined, 'BR')).toEqual({ type: 'unknown' });
    expect(kycRejectionOf([], 'BR')).toEqual({ type: 'unknown' });
  });

  it('só a mensagem, sem código: desconhecida (a frase em inglês não decide)', () => {
    expect(
      kycRejectionOf([{ message: 'some corners were cut off' }], 'BR'),
    ).toEqual({ type: 'unknown' });
  });

  it('frente faltando: só a frente do documento', () => {
    expect(kycRejectionOf(w('DOCUMENT_FRONT_MISSING'), 'BR')).toEqual({
      type: 'fix',
      fixes: [{ item: 'document', reason: 'sides', sides: 'front' }],
    });
  });

  it('frente e verso em avisos separados viram os dois lados', () => {
    expect(
      kycRejectionOf(
        w('DOCUMENT_FRONT_MISSING', 'DOCUMENT_BACK_MISSING'),
        'BR',
      ),
    ).toEqual({
      type: 'fix',
      fixes: [{ item: 'document', reason: 'sides', sides: 'both' }],
    });
  });

  it('sem lado no aviso: os dois lados', () => {
    expect(kycRejectionOf(w('GLARE_DETECTED'), 'MX')).toEqual({
      type: 'fix',
      fixes: [{ item: 'document', reason: 'glare', sides: 'both' }],
    });
  });

  it('aceita o motivo com nome legível, num aviso só ou em texto', () => {
    const fix = {
      type: 'fix',
      fixes: [{ item: 'document', reason: 'corners', sides: 'both' }],
    };
    expect(kycRejectionOf('Document corners cut off', 'BR')).toEqual(fix);
    expect(kycRejectionOf({ code: 'document corners cut off' }, 'BR')).toEqual(
      fix,
    );
  });

  it('itens em ordem fixa: documento, selfie, número fiscal', () => {
    const result = kycRejectionOf(
      w('INVALID_TAX_ID', 'FACE_BLUR', 'IMAGE_TOO_BLURRY'),
      'AR',
    );
    expect(result).toEqual({
      type: 'fix',
      fixes: [
        { item: 'document', reason: 'legibility', sides: 'both' },
        { item: 'selfie', reason: 'selfieQuality' },
        { item: 'taxId', reason: 'taxId' },
      ],
    });
  });

  it('avisos só informativos não mudam nada', () => {
    expect(kycRejectionOf(w('VPN_DETECTED', 'FACE_BLUR'), 'BR')).toEqual({
      type: 'fix',
      fixes: [{ item: 'selfie', reason: 'selfieQuality' }],
    });
    expect(kycRejectionOf(w('VPN_DETECTED'), 'BR')).toEqual({
      type: 'unknown',
    });
  });

  it('um código fora da lista torna a recusa desconhecida', () => {
    expect(kycRejectionOf(w('FACE_BLUR', 'SOMETHING_NEW'), 'BR')).toEqual({
      type: 'unknown',
    });
  });

  it('fraude ou sanção: sem reenvio, mesmo com itens para corrigir', () => {
    expect(kycRejectionOf(w('GLARE_DETECTED', 'FAKE_ID'), 'BR')).toEqual({
      type: 'final',
      reason: 'blocked',
    });
  });

  it('duplicado tem texto próprio, em qualquer ordem', () => {
    expect(kycRejectionOf(w('DUPLICATED', 'FAKE_ID'), 'BR')).toEqual({
      type: 'final',
      reason: 'duplicate',
    });
    expect(kycRejectionOf(w('FAKE_ID', 'DUPLICATED'), 'BR')).toEqual({
      type: 'final',
      reason: 'duplicate',
    });
  });

  it('comprovante de endereço só na Colômbia', () => {
    expect(
      kycRejectionOf(w('ADDRESS_DOCUMENT_ADDRESS_MISMATCH'), 'CO'),
    ).toEqual({
      type: 'fix',
      fixes: [{ item: 'addressProof', reason: 'addressProof' }],
    });
    expect(
      kycRejectionOf(w('ADDRESS_DOCUMENT_ADDRESS_MISMATCH'), 'BR'),
    ).toEqual({ type: 'unknown' });
  });
});
