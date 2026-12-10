import { AsyncLocalStorage } from 'async_hooks';

/**
 * O que uma ação de administração em andamento carrega até os serviços: o id
 * do registro e, quando o serviço informa, o antes e o depois.
 */
export interface AdminActionContext {
  actionId: string;
  before?: unknown;
  after?: unknown;
}

/**
 * Contexto da ação em andamento. O interceptador abre, ao chamar o handler, e
 * tudo o que o handler chama enxerga o mesmo contexto, também depois de
 * `await`.
 */
export const adminActionContext = new AsyncLocalStorage<AdminActionContext>();
