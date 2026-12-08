/* eslint-disable no-console */
/**
 * Inscrições de avisos da Etherfuse (peça 1d): uma por tipo, cada uma com o
 * seu segredo, que a Etherfuse mostra uma vez só, na criação.
 *
 *   node scripts/etherfuse-webhooks.cjs list
 *   node scripts/etherfuse-webhooks.cjs create <url> [--env-file .env]
 *   node scripts/etherfuse-webhooks.cjs delete <url>
 *
 * `<url>`: o endereço público do backend com /webhooks/etherfuse.
 * `create` recria as três inscrições do endereço (as antigas saem, porque o
 * segredo delas não volta). Com `--env-file`, grava os segredos no arquivo sem
 * mostrá-los; sem ele, mostra cada um uma vez, para ir ao ambiente.
 *
 * Lê ETHERFUSE_API_KEY e ETHERFUSE_BASE_URL do ambiente ou do .env.
 */
const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const EVENTS = {
  orderUpdated: 'ETHERFUSE_WEBHOOK_SECRET_ORDER',
  kycUpdated: 'ETHERFUSE_WEBHOOK_SECRET_KYC',
  paymentAccountUpdated: 'ETHERFUSE_WEBHOOK_SECRET_PAYMENT_ACCOUNT',
};

const baseUrl = (
  process.env.ETHERFUSE_BASE_URL || 'https://api.sand.etherfuse.com'
).replace(/\/+$/, '');
const apiKey = process.env.ETHERFUSE_API_KEY;

async function call(method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const problem = JSON.parse(text);
      detail = problem.detail || problem.title || detail;
    } catch {
      // resposta sem JSON
    }
    throw new Error(`${method} ${route}: ${res.status} ${detail}`);
  }
  return text ? JSON.parse(text) : null;
}

async function list() {
  const data = await call('GET', '/webhook_subscriptions');
  return Array.isArray(data) ? data : (data?.items ?? []);
}

async function removeFor(url) {
  const existing = (await list()).filter((s) => s.url === url);
  for (const sub of existing) {
    await call('DELETE', `/webhook_subscription/${sub.id}`);
    console.log(`removida: ${sub.eventType} (${sub.id})`);
  }
  return existing.length;
}

/** Troca ou acrescenta as chaves no arquivo, sem mostrar os valores. */
function writeEnv(file, values) {
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text = original;
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    if (pattern.test(text)) {
      text = text.replace(pattern, () => line);
    } else {
      if (text && !text.endsWith(eol)) text += eol;
      text += line + eol;
    }
  }
  fs.writeFileSync(file, text);
}

async function main() {
  const [command, url, flag, envFile] = process.argv.slice(2);
  if (!apiKey) throw new Error('ETHERFUSE_API_KEY ausente');

  if (command === 'list') {
    for (const sub of await list()) {
      console.log(`${sub.eventType}\t${sub.url}\t${sub.id}`);
    }
    return;
  }

  if (!url || !/^https:\/\/.+\/webhooks\/etherfuse$/.test(url)) {
    throw new Error('Informe o endereço https://.../webhooks/etherfuse');
  }

  if (command === 'delete') {
    const removed = await removeFor(url);
    console.log(`${removed} inscrição(ões) removida(s)`);
    return;
  }

  if (command === 'create') {
    if (flag && flag !== '--env-file') throw new Error(`Opção ${flag}?`);
    if (flag && !envFile) throw new Error('Informe o arquivo depois de --env-file');
    await removeFor(url);
    const secrets = {};
    for (const [eventType, key] of Object.entries(EVENTS)) {
      const sub = await call('POST', '/webhook_subscription', {
        url,
        eventType,
      });
      if (!sub?.secret) throw new Error(`${eventType}: veio sem segredo`);
      secrets[key] = sub.secret;
      console.log(`criada: ${eventType} (${sub.id})`);
    }
    if (envFile) {
      writeEnv(path.resolve(envFile), secrets);
      console.log(`segredos gravados em ${envFile}: ${Object.keys(secrets).join(', ')}`);
    } else {
      console.log('\nGuarde agora (não aparecem de novo):');
      for (const [key, value] of Object.entries(secrets)) {
        console.log(`${key}=${value}`);
      }
    }
    return;
  }

  throw new Error('Use list, create ou delete');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
