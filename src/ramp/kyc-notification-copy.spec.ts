import {
  formatDeadline,
  kycNotificationCopy,
  type KycCopyInput,
} from './kyc-notification-copy';

const BR: KycCopyInput = { country: 'BR', timeZone: 'America/Sao_Paulo' };
const MX: KycCopyInput = { country: 'MX', timeZone: 'America/Mexico_City' };
const CO: KycCopyInput = { country: 'CO', timeZone: 'America/Bogota' };

const front = [
  {
    item: 'document' as const,
    reason: 'sides' as const,
    sides: 'front' as const,
  },
];

describe('kycNotificationCopy', () => {
  describe('aprovado', () => {
    it('Brasil, em português, como no Figma', () => {
      expect(kycNotificationCopy('KYC_APPROVED', BR, 'pt-BR')).toEqual({
        title: 'Cadastro Pix aprovado',
        body: 'Você já pode depositar e sacar pelo Pix.',
      });
    });

    it('outros países sem o Pix, nos dois idiomas', () => {
      expect(kycNotificationCopy('KYC_APPROVED', MX, 'pt-BR')).toEqual({
        title: 'Cadastro aprovado',
        body: 'Você já pode depositar e sacar.',
      });
      expect(kycNotificationCopy('KYC_APPROVED', MX, 'es')).toEqual({
        title: 'Registro aprobado',
        body: 'Ya puedes depositar y retirar.',
      });
      expect(kycNotificationCopy('KYC_APPROVED', BR, 'es')).toEqual({
        title: 'Registro Pix aprobado',
        body: 'Ya puedes depositar y retirar por Pix.',
      });
    });
  });

  describe('ação necessária', () => {
    it('nomeia o lado e o documento do país', () => {
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...BR, fixes: front, docType: 'ID_CARD' },
          'pt-BR',
        ),
      ).toEqual({
        title: 'Cadastro Pix: ação necessária',
        body: 'É necessário enviar uma nova foto da frente do RG.',
      });
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...MX, fixes: front, docType: 'ID_CARD' },
          'pt-BR',
        ),
      ).toEqual({
        title: 'Cadastro: ação necessária',
        body: 'É necessário enviar uma nova foto da frente da INE.',
      });
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...MX, fixes: front, docType: 'ID_CARD' },
          'es',
        ),
      ).toEqual({
        title: 'Registro: acción necesaria',
        body: 'Es necesario enviar una nueva foto del frente de la INE.',
      });
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...BR, fixes: front, docType: 'ID_CARD' },
          'es',
        ).body,
      ).toBe('Es necesario enviar una nueva foto del frente del RG.');
    });

    it('verso, os dois lados e o passaporte', () => {
      const body = (sides: 'back' | 'both', docType: string) =>
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          {
            ...BR,
            fixes: [{ item: 'document', reason: 'glare', sides }],
            docType,
          },
          'pt-BR',
        ).body;
      expect(body('back', 'DRIVERS')).toBe(
        'É necessário enviar uma nova foto do verso da CNH.',
      );
      expect(body('both', 'ID_CARD')).toBe(
        'É necessário enviar novas fotos da frente e do verso do RG.',
      );
      expect(body('both', 'PASSPORT')).toBe(
        'É necessário enviar uma nova foto do passaporte.',
      );
    });

    it('documento sem tipo conhecido: "do documento"', () => {
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...BR, fixes: front, docType: null },
          'pt-BR',
        ).body,
      ).toBe('É necessário enviar uma nova foto da frente do documento.');
      expect(
        kycNotificationCopy(
          'KYC_ACTION_REQUIRED',
          { ...CO, fixes: front, docType: 'DRIVERS' },
          'es',
        ).body,
      ).toBe('Es necesario enviar una nueva foto del frente del documento.');
    });

    it('selfie, número fiscal e comprovante', () => {
      const body = (input: KycCopyInput, lang: 'pt-BR' | 'es') =>
        kycNotificationCopy('KYC_ACTION_REQUIRED', input, lang).body;
      expect(
        body(
          { ...BR, fixes: [{ item: 'selfie', reason: 'selfieQuality' }] },
          'pt-BR',
        ),
      ).toBe('É necessário enviar uma nova selfie.');
      expect(
        body({ ...MX, fixes: [{ item: 'taxId', reason: 'taxId' }] }, 'pt-BR'),
      ).toBe('É necessário corrigir a CURP.');
      expect(
        body({ ...MX, fixes: [{ item: 'taxId', reason: 'taxId' }] }, 'es'),
      ).toBe('Es necesario corregir la CURP.');
      expect(
        body(
          { ...CO, fixes: [{ item: 'addressProof', reason: 'addressProof' }] },
          'es',
        ),
      ).toBe('Es necesario enviar un nuevo comprobante de domicilio.');
    });

    it('mais de um item, ou nenhum: "alguns itens"', () => {
      const many = {
        ...BR,
        fixes: [
          ...front,
          { item: 'selfie' as const, reason: 'selfieQuality' as const },
        ],
      };
      expect(
        kycNotificationCopy('KYC_ACTION_REQUIRED', many, 'pt-BR').body,
      ).toBe('É necessário reenviar alguns itens do cadastro.');
      expect(kycNotificationCopy('KYC_ACTION_REQUIRED', BR, 'es').body).toBe(
        'Es necesario reenviar algunos elementos del registro.',
      );
    });
  });

  it('não aprovado', () => {
    expect(kycNotificationCopy('KYC_REJECTED', BR, 'pt-BR')).toEqual({
      title: 'Cadastro Pix não aprovado',
      body: 'Toque para ver os detalhes.',
    });
    expect(kycNotificationCopy('KYC_REJECTED', MX, 'es')).toEqual({
      title: 'Registro no aprobado',
      body: 'Toca para ver los detalles.',
    });
  });

  describe('pedido de informação e lembrete', () => {
    it('a data do prazo é a do fuso do país', () => {
      // 02:00 em UTC do dia 26 ainda é dia 25 em São Paulo.
      const deadline = new Date('2026-12-26T02:00:00Z');
      expect(
        kycNotificationCopy('KYC_INFO_REQUESTED', { ...BR, deadline }, 'pt-BR'),
      ).toEqual({
        title: 'Informações adicionais necessárias',
        body: 'Envie as informações solicitadas até 25/12.',
      });
    });

    it('lembrete em espanhol', () => {
      const deadline = new Date('2026-12-26T15:00:00Z');
      expect(
        kycNotificationCopy('KYC_INFO_REMINDER', { ...MX, deadline }, 'es'),
      ).toEqual({
        title: 'Plazo de respuesta: 3 días',
        body: 'Envía la información solicitada antes del 26/12.',
      });
    });

    it('sem prazo conhecido, sem data', () => {
      expect(kycNotificationCopy('KYC_INFO_REQUESTED', BR, 'pt-BR').body).toBe(
        'Envie as informações solicitadas.',
      );
      expect(kycNotificationCopy('KYC_INFO_REMINDER', BR, 'es').body).toBe(
        'Envía la información solicitada.',
      );
    });
  });

  it('formatDeadline: dia e mês com dois dígitos', () => {
    expect(
      formatDeadline(new Date('2027-01-05T12:00:00Z'), 'America/Bogota'),
    ).toBe('05/01');
  });
});
