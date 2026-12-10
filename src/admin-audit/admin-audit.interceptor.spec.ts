import { BadRequestException, ConflictException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { firstValueFrom, of, defer, throwError } from 'rxjs';
import { adminActionContext } from './admin-audit.context';
import { AdminAuditInterceptor, readActor } from './admin-audit.interceptor';

function contextFor(request: Record<string, unknown>, adminOnly = true) {
  const reflector = {
    getAllAndOverride: jest.fn().mockReturnValue(adminOnly),
  } as unknown as Reflector;
  const context = {
    getType: () => 'http',
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
  return { reflector, context };
}

const PATCH = {
  method: 'PATCH',
  headers: { 'x-admin-actor': ' Matheus ' },
  route: { path: '/admin/vaults/:id' },
  path: '/admin/vaults/vault-1',
  params: { id: 'vault-1' },
  body: { depositsEnabled: false },
};

function harness(request: Record<string, unknown>, adminOnly = true) {
  const audit = {
    start: jest.fn().mockResolvedValue('act_1'),
    finish: jest.fn().mockResolvedValue(undefined),
  };
  const { reflector, context } = contextFor(request, adminOnly);
  const interceptor = new AdminAuditInterceptor(reflector, audit as any);
  return { interceptor, context, audit };
}

describe('AdminAuditInterceptor', () => {
  it('registra antes, roda a ação no contexto e completa depois', async () => {
    const { interceptor, context, audit } = harness(PATCH);
    let seenActionId: string | undefined;
    const handler = {
      handle: () =>
        defer(() => {
          seenActionId = adminActionContext.getStore()?.actionId;
          return of({ ok: true });
        }),
    };

    const result = await firstValueFrom(
      interceptor.intercept(context, handler),
    );

    expect(result).toEqual({ ok: true });
    expect(audit.start).toHaveBeenCalledWith({
      actor: 'Matheus',
      method: 'PATCH',
      route: '/admin/vaults/:id',
      params: { id: 'vault-1' },
      body: { depositsEnabled: false },
    });
    expect(seenActionId).toBe('act_1');
    expect(audit.finish).toHaveBeenCalledWith({ actionId: 'act_1' });
  });

  it('sem quem faz: 400, nada registrado e a ação não roda', async () => {
    const { interceptor, context, audit } = harness({
      ...PATCH,
      headers: {},
    });
    const handle = jest.fn(() => of({}));

    const error = await firstValueFrom(
      interceptor.intercept(context, { handle }),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      code: 'ADMIN_ACTOR_REQUIRED',
    });
    expect(audit.start).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });

  it('registro que não grava: a ação não acontece', async () => {
    const { interceptor, context, audit } = harness(PATCH);
    audit.start.mockRejectedValue(new Error('sem banco'));
    const handle = jest.fn(() => of({}));

    await expect(
      firstValueFrom(interceptor.intercept(context, { handle })),
    ).rejects.toThrow('sem banco');
    expect(handle).not.toHaveBeenCalled();
  });

  it('ação recusada: registra o erro e devolve o mesmo erro', async () => {
    const { interceptor, context, audit } = harness(PATCH);
    const refused = new ConflictException('não pode');

    const error = await firstValueFrom(
      interceptor.intercept(context, {
        handle: () => throwError(() => refused),
      }),
    ).catch((e: unknown) => e);

    expect(error).toBe(refused);
    expect(audit.finish).toHaveBeenCalledWith({ actionId: 'act_1' }, refused);
  });

  it('leitura e rota fora da administração passam sem registro', async () => {
    for (const [request, adminOnly] of [
      [{ ...PATCH, method: 'GET' }, true],
      [PATCH, false],
    ] as const) {
      const { interceptor, context, audit } = harness(request, adminOnly);
      await firstValueFrom(
        interceptor.intercept(context, { handle: () => of('ok') }),
      );
      expect(audit.start).not.toHaveBeenCalled();
    }
  });
});

describe('readActor', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['   ', null],
    ['a'.repeat(101), null],
    ['linha\nquebrada', null],
    [['Maycon', 'outro'], 'Maycon'],
    ['  Carol  ', 'Carol'],
  ])('%j → %j', (raw, expected) => {
    expect(readActor(raw as any)).toBe(expected);
  });
});
