# BlindPay — dezembro/2026 (development)

Referências: [onboarding de clientes](https://blindpay.com/changelog/2026-11-27-new-customer-onboarding), [titularidade de carteiras Pix/TED](https://blindpay.com/changelog/2026-12-15-wallet-ownership-pix-ted), [Travel Rule](https://blindpay.com/docs/kb/brazil-wallet-travel-rule), [OpenAPI](https://api.blindpay.com/doc). Enums conferidos em 23/12/2026.

## Novo KYC e reenvio

Pessoa física: nacionalidade e número impresso no documento de identidade (não inferir pelo CPF, país do cadastro ou endereço). Nacionalidade BR: perfil econômico, ocupação, finalidade, receita e volume estimados, tipo de comprovante de renda e comprovante de residência. Finalidade `other` exige descrição. CO mantém requisitos enhanced inclusive arquivo de renda e finalidade das transações. O erro local `BLINDPAY_KYC_PROFILE_REQUIRED` impede a criação de um novo customer incompleto; o mesmo construtor é usado na criação e no reenvio. Etherfuse permanece independente. Cadastros aprovados existentes não são recriados por esta mudança.

## Carteiras Pix

Após 25/12/2026 00:00 America/Sao_Paulo (03:00 UTC), depositar e preparar ou enviar saque exigem registro no provedor com titularidade e ambas as finalidades válidas. O app antigo não consegue corrigir declaração ausente. Uma cotação ou delegação anterior não dispensa a validação na criação/envio. AR, CO, MX e Etherfuse não recebem esse bloqueio. Consulta de histórico e conciliação de pagamentos já enviados permanecem disponíveis.

- GET `/ramp/receiver/wallet-compliance?country=BR&stellarAddress=...`: autenticado, carteira vinculada ao Privy do usuário. Retorna `complete`, `registered`, `ownerType`, `payinPurpose`, `payoutPurpose`; não modifica a carteira.
- POST `/ramp/receiver/wallets`: campos opcionais em conjunto `ownerType: self_custody`, `payinPurpose` e `payoutPurpose` explicitamente declarados pelo usuário. Carteira existente incompleta e própria: PATCH no provedor, sem recriar; carteira completa: não alterar, inclusive declaração de outra titularidade cadastrada no dashboard. Titularidade de terceiros incompleta precisa de atendimento, não deve ser convertida em própria. O registro antigo `is_self_custody` não comprova essas novas declarações.
- Erro de bloqueio: HTTP 409, `BLINDPAY_WALLET_DECLARATION_REQUIRED`. Não registrar uma finalidade padrão.
- Caso o reenvio de KYC exija reconstrução do customer no provedor, confirme novamente a carteira nova; não copie declarações inventadas.

As respostas de GET/POST/PATCH de blockchain-wallets são vinculadas ao customer pelo caminho da requisição e podem omitir `customer_id` e `receiver_id` ([documentação](https://blindpay.com/docs/blockchain-wallets#response-fields), [mudança de API](https://blindpay.com/changelog/2026-06-04-customers-rename)). Aceitar esse formato apenas no escopo do customer autenticado, com rede, endereço e ID da carteira (quando conhecido) correspondentes; rejeitar qualquer vínculo explícito divergente. Antes de promover, confirmar esse formato com uma resposta real de staging redigida e homologar depósito e saque.

Não há alteração de schema ou backfill de declarações. A resposta real do provedor é fonte de verdade; testes locais usam mocks. Homologar KYC e Pix com contas de teste autorizadas, junto com o mobile, antes de promover para produção. Nenhuma chamada real de criação/alteração ou movimentação financeira foi executada no desenvolvimento.
