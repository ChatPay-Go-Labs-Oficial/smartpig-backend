import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { Decimal } from '@prisma/client/runtime/library';
import {
  assetIdOf,
  findAssetBySymbol,
  readAssetRegistry,
  type AssetDefinition,
} from '../config/asset-registry';
import {
  Asset,
  Horizon,
  Keypair,
  TransactionBuilder,
  Transaction,
  Operation,
  BASE_FEE,
  Memo,
} from '@stellar/stellar-sdk';

// 10 minutes for the user to sign and submit
export const TX_TIMEOUT_SECONDS = 600;

const DEFAULT_FEE_BUMP_BASE_FEE = 500;
const DEFAULT_FEE_BUMP_MULTIPLIER = 2;
const MAX_FEE_BUMP_ATTEMPTS = 3;
/** Folga depois do fim do prazo da transação para dar como não enviada. */
const TIME_BOUNDS_MARGIN_MS = 60_000;

/**
 * O envio pode ter entrado na rede: ela não respondeu, ou respondeu com tempo
 * esgotado, sem código de resultado. Mesmo status e texto de antes para quem
 * já trata o erro; quem precisa distinguir confere a transação na rede.
 */
export class StellarSubmissionUncertainError extends BadRequestException {}

/** Resultado de uma transação na rede; null se ela não está lá. */
export type StellarTransactionOutcome = 'success' | 'failed' | null;

@Injectable()
export class StellarService {
  private readonly logger = new Logger(StellarService.name);
  private readonly server: Horizon.Server;
  private readonly networkPassphrase: string;
  private readonly horizonUrl: string;
  private readonly usdcAsset: Asset;
  private readonly tesouroAsset: Asset | null;
  /** Every asset this deployment knows, from the shared registry. */
  private readonly assetRegistry: AssetDefinition[];
  private readonly feeBumpBaseFee: string;
  private readonly feeBumpMultiplier: number;
  private treasuryKeypair: Keypair | null = null;

  constructor(private readonly config: ConfigService) {
    const network = this.config.get<string>('DEFINDEX_NETWORK', 'testnet');
    this.networkPassphrase = this.config.getOrThrow<string>(
      'STELLAR_NETWORK_PASSPHRASE',
    );
    this.horizonUrl = this.config.getOrThrow<string>('STELLAR_HORIZON_URL');
    this.feeBumpBaseFee = String(
      this.config.get<number>(
        'STELLAR_FEE_BUMP_BASE_FEE',
        DEFAULT_FEE_BUMP_BASE_FEE,
      ),
    );
    this.feeBumpMultiplier = this.config.get<number>(
      'STELLAR_FEE_BUMP_MULTIPLIER',
      DEFAULT_FEE_BUMP_MULTIPLIER,
    );
    this.usdcAsset = new Asset(
      this.config.getOrThrow<string>('STELLAR_USDC_ASSET_CODE'),
      this.config.getOrThrow<string>('STELLAR_USDC_ISSUER'),
    );

    const tesouroCode = this.config.get<string>('STELLAR_TESOURO_ASSET_CODE');
    const tesouroIssuer = this.config.get<string>('STELLAR_TESOURO_ISSUER');
    if (Boolean(tesouroCode) !== Boolean(tesouroIssuer)) {
      throw new Error(
        'STELLAR_TESOURO_ASSET_CODE and STELLAR_TESOURO_ISSUER must be configured together',
      );
    }
    this.tesouroAsset =
      tesouroCode && tesouroIssuer
        ? new Asset(tesouroCode, tesouroIssuer)
        : null;

    this.assetRegistry = readAssetRegistry(
      network,
      this.config.get<string>('STELLAR_ASSETS_JSON'),
    );

    this.server = new Horizon.Server(this.horizonUrl);
    this.logger.log(
      `StellarService initialized on ${network} (${this.horizonUrl}), USDC=${this.getUsdcAssetId()}, TESOURO=${this.tesouroAsset ? this.assetId(this.tesouroAsset) : 'disabled'}, registry=${this.assetRegistry.map((a) => a.symbol).join('/')}`,
    );
  }

  getUsdcAssetId(): string {
    return this.assetId(this.usdcAsset);
  }

  /** Asset id of the secondary asset, or null when TESOURO is not configured. */
  getTesouroAssetId(): string | null {
    return this.tesouroAsset ? this.assetId(this.tesouroAsset) : null;
  }

  private assetId(asset: Asset): string {
    return `${asset.getCode()}:${asset.getIssuer()}`;
  }

  private loadTreasury(): Keypair {
    if (this.treasuryKeypair) return this.treasuryKeypair;
    const secret = this.config.get<string>('TREASURY_STELLAR_SECRET');
    if (!secret)
      throw new BadRequestException(
        'TREASURY_STELLAR_SECRET is not configured',
      );
    this.treasuryKeypair = Keypair.fromSecret(secret);
    return this.treasuryKeypair;
  }

  /** Every asset this deployment supports. */
  listAssets(): AssetDefinition[] {
    return this.assetRegistry;
  }

  /**
   * Resolves a symbol from the registry.
   *
   * Accepts DeFindex's `"native"` for XLM, which is what reaches us from
   * `getVaultInfo` and from the strategies catalog.
   */
  getAsset(symbol: string): AssetDefinition {
    const asset = findAssetBySymbol(this.assetRegistry, symbol);
    if (!asset) {
      throw new BadRequestException(
        `Asset ${symbol} is not supported on this network (known: ${this.assetRegistry
          .map((a) => a.symbol)
          .join(', ')})`,
      );
    }
    return asset;
  }

  /** The asset the ramp delivers and balances are quoted in. */
  getFundingAsset(): AssetDefinition {
    const funding = this.assetRegistry.find((a) => a.isFundingAsset);
    // The registry validator guarantees exactly one; this keeps the type honest.
    if (!funding) throw new Error('No funding asset in the registry');
    return funding;
  }

  /** A registry definition as a Stellar SDK asset. */
  toStellarAsset(definition: AssetDefinition): Asset {
    return definition.kind === 'NATIVE'
      ? Asset.native()
      : new Asset(definition.code, definition.issuer as string);
  }

  /**
   * Whether the account already trusts an asset.
   *
   * Deliberately separate from `isAccountActivated`, which still means "has the
   * trustlines the onboarding creates". Widening that would make it return false
   * for every existing user, and `auth.service` turns that into
   * `needsActivation: true` while `activateWallet` throws for an already-activated
   * wallet — a broken login for the whole installed base.
   *
   * The native asset needs no trustline, so it is always trusted.
   */
  async hasTrustline(
    stellarAddress: string,
    definition: AssetDefinition,
  ): Promise<boolean> {
    if (definition.kind === 'NATIVE') return true;

    let account: Horizon.AccountResponse;
    try {
      account = await this.server.loadAccount(stellarAddress);
    } catch {
      // No account on chain means no trustline, which is the honest answer here.
      return false;
    }

    return account.balances.some(
      (balance) =>
        balance.asset_type !== 'native' &&
        'asset_code' in balance &&
        balance.asset_code === definition.code &&
        balance.asset_issuer === definition.issuer,
    );
  }

  /**
   * A conta já confia numa moeda com este código (e deste emissor, quando
   * informado)? Serve à rampa, cuja moeda na rede de teste (USDB da BlindPay)
   * não está no registry. Sem conta na rede, a resposta é não.
   */
  async hasTrustlineToCode(
    stellarAddress: string,
    code: string,
    issuer?: string,
  ): Promise<boolean> {
    let account: Horizon.AccountResponse;
    try {
      account = await this.server.loadAccount(stellarAddress);
    } catch {
      return false;
    }
    return account.balances.some(
      (balance) =>
        balance.asset_type !== 'native' &&
        'asset_code' in balance &&
        balance.asset_code === code &&
        (!issuer || balance.asset_issuer === issuer),
    );
  }

  /** Emissor do USDC configurado para a rede atual. */
  getUsdcIssuer(): string {
    return this.usdcAsset.getIssuer();
  }

  /**
   * Builds a **sponsored** trustline XDR, pre-signed by the Treasury.
   *
   * `buildUsdcTrustlineXdr` cannot be used for a PigFi wallet: it builds on the
   * user's account with `fee: BASE_FEE`, and our wallets are created with
   * `startingBalance: '0'` and sponsored reserves — they hold no spendable XLM, so
   * they can pay neither the fee nor the 0.5 XLM a new trustline reserves.
   *
   * Same shape as activation: Treasury is the transaction source with `fee: '0'`,
   * the user's operation carries an explicit source, and the Treasury sponsors the
   * reserve. The caller submits it through `submitFeeBumpTransaction`, which pins
   * the hash and escalates the fee.
   */
  async buildSponsoredTrustlineXdr(
    userAddress: string,
    definition: AssetDefinition,
  ): Promise<string> {
    if (definition.kind === 'NATIVE') {
      throw new BadRequestException(
        `${definition.symbol} is the native asset and needs no trustline`,
      );
    }

    const treasuryKeypair = this.loadTreasury();
    const treasuryPublicKey = treasuryKeypair.publicKey();

    if (!(await this.accountExistsOnChain(userAddress))) {
      throw new BadRequestException(
        `Stellar account ${userAddress} does not exist yet. Activate the wallet before adding a trustline.`,
      );
    }

    let treasuryAccount: Horizon.AccountResponse;
    try {
      treasuryAccount = await this.server.loadAccount(treasuryPublicKey);
    } catch {
      throw new BadRequestException(
        `Treasury account ${treasuryPublicKey} not found on the Stellar network. Ensure it is funded.`,
      );
    }

    const asset = this.toStellarAsset(definition);

    const tx = new TransactionBuilder(treasuryAccount, {
      fee: '0',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        Operation.beginSponsoringFutureReserves({ sponsoredId: userAddress }),
      )
      .addOperation(Operation.changeTrust({ asset, source: userAddress }))
      .addOperation(
        Operation.endSponsoringFutureReserves({ source: userAddress }),
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    // The Treasury signs the inner transaction, authorizing the sponsorship.
    tx.sign(treasuryKeypair);

    this.logger.log(
      `Sponsored trustline XDR built for ${userAddress} asset=${assetIdOf(definition)}`,
    );

    return tx.toEnvelope().toXDR('base64');
  }

  /**
   * Builds an unsigned XDR for a ChangeTrust operation that adds USDC as a
   * trusted asset on the given Stellar account. The client must sign and
   * submit the XDR to the network.
   */
  async buildUsdcTrustlineXdr(stellarAddress: string): Promise<string> {
    let account: Horizon.AccountResponse;
    try {
      account = await this.server.loadAccount(stellarAddress);
    } catch {
      this.logger.warn(
        `Account not found on Stellar network: ${stellarAddress}`,
      );
      throw new BadRequestException(
        `Stellar account ${stellarAddress} not found on the network. ` +
          'The account must be funded before a trustline can be created.',
      );
    }

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(Operation.changeTrust({ asset: this.usdcAsset }))
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    const xdr = tx.toXDR();
    this.logger.log(`USDC trustline XDR built for account ${stellarAddress}`);
    return xdr;
  }

  /**
   * Builds a **sponsored path payment**, pre-signed by the Treasury.
   *
   * A self-payment: source and destination are both the user's account, so their
   * funding asset leaves and the target asset arrives in the same operation. The
   * counterparty is the market — the SDEX order book and the classic liquidity
   * pools — which is why this needs no inventory of ours.
   *
   * `destMin` is the protection that matters. If the route degrades between
   * building this and it reaching the ledger, the operation fails atomically and
   * the user keeps their funds; they never get a bad rate silently.
   *
   * Treasury is the transaction source with `fee: '0'` and signs the inner
   * transaction, exactly as in activation: the user's wallet holds no spendable
   * XLM. The caller submits through `submitFeeBumpTransaction`, which pins the
   * hash so the client can only add a signature.
   */
  async buildPathPaymentXdr(params: {
    userAddress: string;
    sendAsset: Asset;
    sendAmount: string;
    destAsset: Asset;
    destMin: string;
    path: Asset[];
  }): Promise<string> {
    const { userAddress, sendAsset, sendAmount, destAsset, destMin, path } =
      params;

    const treasuryKeypair = this.loadTreasury();
    const treasuryPublicKey = treasuryKeypair.publicKey();

    let treasuryAccount: Horizon.AccountResponse;
    try {
      treasuryAccount = await this.server.loadAccount(treasuryPublicKey);
    } catch {
      throw new BadRequestException(
        `Treasury account ${treasuryPublicKey} not found on the Stellar network. Ensure it is funded.`,
      );
    }

    const tx = new TransactionBuilder(treasuryAccount, {
      fee: '0',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(
        Operation.pathPaymentStrictSend({
          source: userAddress,
          sendAsset,
          sendAmount,
          destination: userAddress,
          destAsset,
          destMin,
          path,
        }),
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    tx.sign(treasuryKeypair);

    this.logger.log(
      `Path payment XDR built for ${userAddress}: ${sendAmount} ${sendAsset.getCode()} → min ${destMin} ${destAsset.getCode()} (hops=${path.length})`,
    );

    return tx.toEnvelope().toXDR('base64');
  }

  /**
   * Envio de USDC da carteira da pessoa para um endereço, com memo: o saque
   * pela Etherfuse, que diz para onde mandar. Mesmo padrão do
   * `buildPathPaymentXdr`: a tesouraria é a origem da transação, com taxa 0, e
   * assina; a operação sai da carteira da pessoa, que assina no aparelho; o
   * envio passa pelo `submitFeeBumpTransaction`, que confere a transação.
   *
   * O memo vem pronto (do provedor) ou como texto.
   */
  async buildUsdcPaymentXdr(params: {
    userAddress: string;
    destination: string;
    amount: string;
    memo?: Memo | string | null;
  }): Promise<string> {
    const { userAddress, destination, amount } = params;
    const treasuryKeypair = this.loadTreasury();
    const treasuryPublicKey = treasuryKeypair.publicKey();

    let treasuryAccount: Horizon.AccountResponse;
    try {
      treasuryAccount = await this.server.loadAccount(treasuryPublicKey);
    } catch {
      throw new BadRequestException(
        `Treasury account ${treasuryPublicKey} not found on the Stellar network. Ensure it is funded.`,
      );
    }

    const memo =
      params.memo == null
        ? Memo.none()
        : typeof params.memo === 'string'
          ? Memo.text(params.memo)
          : params.memo;

    const tx = new TransactionBuilder(treasuryAccount, {
      fee: '0',
      networkPassphrase: this.networkPassphrase,
      memo,
    })
      .addOperation(
        Operation.payment({
          source: userAddress,
          destination,
          asset: this.usdcAsset,
          amount,
        }),
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    tx.sign(treasuryKeypair);
    this.logger.log(`USDC payment XDR built for ${userAddress}: ${amount}`);
    return tx.toEnvelope().toXDR('base64');
  }

  /** O memo de uma transação pronta (de um provedor), para usar o mesmo. */
  memoOfXdr(xdr: string): Memo | null {
    try {
      const tx = TransactionBuilder.fromXDR(xdr, this.networkPassphrase);
      const memo = 'memo' in tx ? tx.memo : null;
      return memo && memo.type !== 'none' ? memo : null;
    } catch {
      return null;
    }
  }

  /**
   * How much the account actually received from a submitted path payment.
   *
   * Read from the transaction's effects rather than from the quote: the quote is a
   * prediction, and the deposit that follows must be sized by what arrived. Falls
   * back to null rather than guessing, so a caller cannot mistake an unread result
   * for a zero.
   */
  async readPathPaymentReceived(
    txHash: string,
    userAddress: string,
    destAsset: Asset,
  ): Promise<Decimal | null> {
    try {
      const { records } = await this.server
        .effects()
        .forTransaction(txHash)
        .limit(200)
        .call();

      const wanted = destAsset.isNative()
        ? { asset_type: 'native' }
        : {
            asset_code: destAsset.getCode(),
            asset_issuer: destAsset.getIssuer(),
          };

      const credit = records.find((effect) => {
        const e = effect as unknown as Record<string, unknown>;
        if (e.type !== 'account_credited') return false;
        if (e.account !== userAddress) return false;
        if (destAsset.isNative()) return e.asset_type === 'native';
        return (
          e.asset_code === wanted.asset_code &&
          e.asset_issuer === wanted.asset_issuer
        );
      }) as unknown as { amount?: string } | undefined;

      return credit?.amount ? new Decimal(credit.amount) : null;
    } catch (err) {
      this.logger.warn(
        `Could not read received amount for tx ${txHash}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Submits a signed Stellar transaction to the network via the Horizon HTTP API.
   * Uses direct HTTP call instead of Transaction constructor to avoid SDK
   * parsing issues with certain operation types (e.g. ChangeTrust).
   */
  async submitSignedXdr(signedXdr: string): Promise<{ hash: string }> {
    try {
      const url = `${this.horizonUrl}/transactions`;
      const body = new URLSearchParams({ tx: signedXdr });
      const { data } = await axios.post<{ hash: string }>(
        url,
        body.toString(),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        },
      );
      this.logger.log(`Transaction submitted: ${data.hash}`);
      return { hash: data.hash };
    } catch (err: unknown) {
      const resp = getHorizonResponse(err);
      this.logger.error(`Horizon error response: ${JSON.stringify(resp)}`);
      const extras = getRecordProperty(resp, 'extras');
      const resultCodes = getRecordProperty(extras, 'result_codes');
      const txCode = getStringProperty(resultCodes, 'tx') ?? '';
      const opCodes = getStringArrayProperty(resultCodes, 'operations');
      const rawDetail =
        txCode ||
        opCodes.join(', ') ||
        getStringProperty(resp, 'title') ||
        getErrorMessage(err) ||
        'Unknown error';
      const humanMessage = translateStellarError(rawDetail);
      this.logger.error(
        `Failed to submit transaction: ${humanMessage} (raw: ${rawDetail})`,
      );
      throw new BadRequestException(`Transaction failed: ${humanMessage}`);
    }
  }

  /**
   * Builds a partially-signed inner XDR for sponsored account activation.
   * Transaction fee is set to "0" — the FeeBump covers the real fee.
   *
   * The inner transaction is pre-signed by Treasury. The user must add their
   * signature via Privy before returning for FeeBump wrapping + submission.
   *
   * Flow:
   *   1. BeginSponsoringFutureReserves (Treasury → User)
   *   2. CreateAccount (Treasury → User, startingBalance: 0)
   *   3. ChangeTrust USDC (User)
   *   4. ChangeTrust TESOURO (User, only when configured)
   *   5. EndSponsoringFutureReserves (User)
   *
   * Cost per user:
   *   - 0.5 XLM locked (conta base, patrocinado)
   *   - 0.5 XLM per configured trustline (patrocinado)
   *   - ~0.001 XLM fee (pago via FeeBump pela Treasury)
   *   Total: 0 XLM transferido; reserva bloqueada varia conforme as trustlines configuradas
   */
  async buildActivationXdr(userAddress: string): Promise<string> {
    const treasuryKeypair = this.loadTreasury();
    const treasuryPublicKey = treasuryKeypair.publicKey();

    this.logger.log(
      `Loading treasury account ${treasuryPublicKey} from Horizon`,
    );

    let treasuryAccount: Horizon.AccountResponse;
    try {
      treasuryAccount = await this.server.loadAccount(treasuryPublicKey);
    } catch {
      this.logger.error(
        `Treasury account ${treasuryPublicKey} not found on network`,
      );
      throw new BadRequestException(
        `Treasury account ${treasuryPublicKey} not found on the Stellar network. Ensure it is funded.`,
      );
    }

    const accountExists = await this.accountExistsOnChain(userAddress);
    // Inner transaction: fee "0" (FeeBump cobrirá)
    const builder = new TransactionBuilder(treasuryAccount, {
      fee: '0',
      networkPassphrase: this.networkPassphrase,
    });

    if (accountExists) {
      // The account exists, so no CreateAccount — but the trustlines still reserve
      // 0.5 XLM each, and our wallets hold no spendable XLM. Without sponsorship
      // this branch failed with op_low_reserve for exactly the users it was meant
      // to repair.
      this.logger.log(
        `Activation: account ${userAddress} already exists, adding sponsored trustlines`,
      );
      builder.addOperation(
        Operation.beginSponsoringFutureReserves({ sponsoredId: userAddress }),
      );
      builder.addOperation(
        Operation.changeTrust({
          asset: this.usdcAsset,
          source: userAddress,
        }),
      );
      if (this.tesouroAsset) {
        builder.addOperation(
          Operation.changeTrust({
            asset: this.tesouroAsset,
            source: userAddress,
          }),
        );
      }
      builder.addOperation(
        Operation.endSponsoringFutureReserves({ source: userAddress }),
      );
    } else {
      builder
        .addOperation(
          Operation.beginSponsoringFutureReserves({
            sponsoredId: userAddress,
          }),
        )
        .addOperation(
          Operation.createAccount({
            destination: userAddress,
            startingBalance: '0',
            source: treasuryPublicKey,
          }),
        )
        .addOperation(
          Operation.changeTrust({
            asset: this.usdcAsset,
            source: userAddress,
          }),
        );
      if (this.tesouroAsset) {
        builder.addOperation(
          Operation.changeTrust({
            asset: this.tesouroAsset,
            source: userAddress,
          }),
        );
      }
      builder.addOperation(
        Operation.endSponsoringFutureReserves({
          source: userAddress,
        }),
      );
    }

    const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();

    // Treasury signs the inner transaction (autoriza o patrocínio)
    tx.sign(treasuryKeypair);

    const xdr = tx.toEnvelope().toXDR('base64');
    this.logger.log(
      `Activation XDR built for ${userAddress} (accountExists=${accountExists}, treasury-signed)`,
    );
    return xdr;
  }

  /**
   * Builds a partially-signed inner XDR that closes a user's Stellar account.
   *
   * It is the activation flow in reverse, and reuses the same pieces:
   *   1. Payment of every remaining balance to the Treasury
   *   2. ChangeTrust(limit: 0) on each existing trustline
   *   3. AccountMerge to the Treasury
   *
   * Steps 1 and 2 cannot be reordered. The network rejects ChangeTrust(limit: 0)
   * unless the balance is exactly zero, so the sweep is what makes the trustline
   * removable — and removing the trustlines is what makes the merge possible, since
   * AccountMerge refuses an account that still holds subentries.
   *
   * The sweep is a technical requirement, not a charge. The amount swept is returned
   * so the caller can record it for reconciliation.
   *
   * Balances come from Horizon, never from the client. Fee is "0" — the Treasury
   * covers it with a FeeBump, exactly as it does for activation, because the user's
   * account holds no spendable XLM.
   */
  async buildAccountClosureXdr(userAddress: string): Promise<{
    xdr: string;
    sweptAmount: Decimal;
    sweptAssetSymbol: string | null;
    /** Every asset swept, since the scalars above can only carry one. */
    sweptAssets: { assetSymbol: string; assetId: string; amount: string }[];
  }> {
    const treasuryKeypair = this.loadTreasury();
    const treasuryPublicKey = treasuryKeypair.publicKey();

    let userAccount: Horizon.AccountResponse;
    try {
      userAccount = await this.server.loadAccount(userAddress);
    } catch {
      throw new BadRequestException(
        `Account ${userAddress} not found on the Stellar network`,
      );
    }

    let treasuryAccount: Horizon.AccountResponse;
    try {
      treasuryAccount = await this.server.loadAccount(treasuryPublicKey);
    } catch {
      throw new BadRequestException(
        `Treasury account ${treasuryPublicKey} not found on the Stellar network. Ensure it is funded.`,
      );
    }

    const builder = new TransactionBuilder(treasuryAccount, {
      fee: '0',
      networkPassphrase: this.networkPassphrase,
    });

    const sweeps: { asset: Asset; amount: string }[] = [];
    const trustlinesToRemove: Asset[] = [];

    // Every non-native trustline the account actually holds, read from the
    // balances already loaded above.
    //
    // This used to iterate a fixed [usdcAsset, tesouroAsset] list, which meant any
    // other trustline survived the closure and AccountMerge then failed with
    // op_has_sub_entries — the user could not delete their account at all. The
    // EURC vault makes that concrete, but the account is the user's and another
    // client could have opened any trustline on it.
    for (const line of userAccount.balances) {
      if (
        line.asset_type === 'native' ||
        !('asset_code' in line) ||
        !line.asset_code ||
        !line.asset_issuer
      ) {
        // The native balance leaves with the AccountMerge; it needs no sweep and
        // has no trustline to remove.
        continue;
      }

      const asset = new Asset(line.asset_code, line.asset_issuer);

      // An open DEX offer buying this asset keeps the trustline alive: the network
      // answers op_cannot_delete and the whole closure fails. The product exposes no
      // DEX, but the wallet is the user's and another client may have used it.
      const buyingLiabilities =
        'buying_liabilities' in line ? line.buying_liabilities : '0';
      if (new Decimal(buyingLiabilities).gt(0)) {
        throw new BadRequestException(
          `Há uma ordem aberta na rede comprando ${asset.getCode()}. Cancele a ordem antes de excluir a conta.`,
        );
      }

      trustlinesToRemove.push(asset);

      const balance = new Decimal(line.balance);
      if (balance.gt(0)) {
        sweeps.push({ asset, amount: balance.toString() });
      }
    }

    for (const sweep of sweeps) {
      builder.addOperation(
        Operation.payment({
          destination: treasuryPublicKey,
          asset: sweep.asset,
          amount: sweep.amount,
          source: userAddress,
        }),
      );
    }

    for (const asset of trustlinesToRemove) {
      builder.addOperation(
        Operation.changeTrust({
          asset,
          limit: '0',
          source: userAddress,
        }),
      );
    }

    builder.addOperation(
      Operation.accountMerge({
        destination: treasuryPublicKey,
        source: userAddress,
      }),
    );

    const tx = builder.setTimeout(TX_TIMEOUT_SECONDS).build();
    tx.sign(treasuryKeypair);

    const swept = this.summariseSweep(sweeps);

    this.logger.log(
      `Closure XDR built for ${userAddress} (sweeps=${sweeps.length}, trustlines=${trustlinesToRemove.length}, treasury-signed)`,
    );

    return {
      xdr: tx.toEnvelope().toXDR('base64'),
      sweptAmount: swept.amount,
      sweptAssetSymbol: swept.assetSymbol,
      sweptAssets: sweeps.map((sweep) => ({
        assetSymbol: sweep.asset.getCode(),
        assetId: this.assetId(sweep.asset),
        amount: sweep.amount,
      })),
    };
  }

  /**
   * `AccountDeletionRequest` records one swept amount and one asset symbol, so a
   * closure that sweeps two assets can only report one. USDC wins, because it is the
   * asset the product actually moves; the secondary asset is logged.
   */
  private summariseSweep(sweeps: { asset: Asset; amount: string }[]): {
    amount: Decimal;
    assetSymbol: string | null;
  } {
    if (sweeps.length === 0) {
      return { amount: new Decimal(0), assetSymbol: null };
    }

    const usdc = sweeps.find(
      (sweep) => sweep.asset.getCode() === this.usdcAsset.getCode(),
    );
    const chosen = usdc ?? sweeps[0];

    if (sweeps.length > 1) {
      this.logger.warn(
        `Closure swept ${sweeps.length} assets; recording only ${chosen.asset.getCode()}`,
      );
    }

    return {
      amount: new Decimal(chosen.amount),
      assetSymbol: chosen.asset.getCode(),
    };
  }

  /**
   * Wraps a fully-signed inner transaction in a FeeBump and submits it.
   * The Treasury pays the fee via FeeBump.
   */
  async submitFeeBumpTransaction(
    innerSignedXdr: string,
    expectedUnsignedXdr?: string,
  ): Promise<{ hash: string }> {
    let baseFee = await this.getRecommendedFeeBumpBaseFee();

    for (let attempt = 1; attempt <= MAX_FEE_BUMP_ATTEMPTS; attempt += 1) {
      const feeBumpXdr = this.buildSponsoredFeeBumpXdr(
        innerSignedXdr,
        expectedUnsignedXdr,
        baseFee,
      );
      const feeBump = TransactionBuilder.fromXDR(
        feeBumpXdr,
        this.networkPassphrase,
      );

      try {
        const result = await this.server.submitTransaction(feeBump);
        const hash = result.hash;
        this.logger.log(
          `FeeBump transaction submitted: ${hash} (baseFee=${baseFee}, attempt=${attempt})`,
        );
        return { hash };
      } catch (err: unknown) {
        const error = parseStellarSubmissionError(err);
        this.logger.error(
          `FeeBump error response: ${JSON.stringify(error.response)}`,
        );

        if (
          error.transactionCode === 'tx_insufficient_fee' &&
          attempt < MAX_FEE_BUMP_ATTEMPTS
        ) {
          baseFee *= 2;
          this.logger.warn(
            `Retrying FeeBump with higher base fee ${baseFee} after tx_insufficient_fee`,
          );
          continue;
        }

        const humanMessage = translateStellarError(error.rawDetail);
        this.logger.error(
          `Failed to submit FeeBump: ${humanMessage} (raw: ${error.rawDetail})`,
        );
        const status = getHorizonStatus(err);
        const uncertain =
          !error.transactionCode &&
          error.operationCodes.length === 0 &&
          (status === undefined || status >= 500);
        if (uncertain) {
          throw new StellarSubmissionUncertainError(
            `Transaction failed: ${humanMessage}`,
          );
        }
        throw new BadRequestException(`Transaction failed: ${humanMessage}`);
      }
    }

    throw new BadRequestException('Transaction failed after fee retries');
  }

  /**
   * Identidade da transação do usuário, conhecida antes do envio: a assinatura
   * não muda o hash, e o envelope da tesouraria tem outro. A rede acha a
   * transação por ele também.
   */
  transactionHash(xdr: string): string {
    return Buffer.from(
      new Transaction(xdr, this.networkPassphrase).hash(),
    ).toString('hex');
  }

  /** A transação entrou na rede, e com que resultado. */
  async transactionOutcome(hash: string): Promise<StellarTransactionOutcome> {
    try {
      const tx = await this.server.transactions().transaction(hash).call();
      return tx.successful ? 'success' : 'failed';
    } catch (err: unknown) {
      if (getHorizonStatus(err) === 404) return null;
      throw err;
    }
  }

  /**
   * O prazo da transação acabou (com uma folga): fora da rede a esta altura,
   * ela não entra mais. Sem prazo, nunca acaba.
   */
  transactionExpired(xdr: string, now = Date.now()): boolean {
    const maxTime = Number(
      new Transaction(xdr, this.networkPassphrase).timeBounds?.maxTime ?? 0,
    );
    return maxTime > 0 && now > maxTime * 1000 + TIME_BOUNDS_MARGIN_MS;
  }

  private async getRecommendedFeeBumpBaseFee(): Promise<number> {
    const configuredFee = Number(this.feeBumpBaseFee);

    try {
      const stats = await this.server.feeStats();
      const networkP90 = Number(stats.fee_charged?.p90 ?? 0);
      if (!Number.isFinite(networkP90) || networkP90 <= 0) return configuredFee;
      return Math.max(
        configuredFee,
        Math.ceil(networkP90 * this.feeBumpMultiplier),
      );
    } catch (error: unknown) {
      this.logger.warn(
        `Unable to load Horizon fee stats; using configured fee ${configuredFee}: ${getErrorMessage(error) ?? stringifyUnknown(error)}`,
      );
      return configuredFee;
    }
  }

  /**
   * Wraps a user-signed transaction in a treasury-signed FeeBump envelope.
   * When expectedUnsignedXdr is provided, only the transaction previously
   * generated by the backend is eligible for sponsorship.
   */
  buildSponsoredFeeBumpXdr(
    innerSignedXdr: string,
    expectedUnsignedXdr?: string,
    baseFee = Number(this.feeBumpBaseFee),
  ): string {
    const treasuryKeypair = this.loadTreasury();
    let innerTx: Transaction;

    try {
      innerTx = new Transaction(innerSignedXdr, this.networkPassphrase);
    } catch {
      throw new BadRequestException('Invalid signed transaction XDR');
    }

    if (innerTx.signatures.length === 0) {
      throw new BadRequestException('Transaction must be signed by the user');
    }

    if (expectedUnsignedXdr) {
      let expectedTx: Transaction;
      try {
        expectedTx = new Transaction(
          expectedUnsignedXdr,
          this.networkPassphrase,
        );
      } catch {
        throw new BadRequestException(
          'Stored unsigned transaction XDR is invalid',
        );
      }

      // `Transaction.hash()` devolve Uint8Array no stellar-sdk 17, que nao tem
      // `.equals`. Buffer mantem a comparacao byte a byte nas duas versoes.
      // Mantenha uma comparacao de bytes aqui: `===` ou `toString()` nao
      // comparam o conteudo e tornariam este pin inoperante.
      if (!Buffer.from(innerTx.hash()).equals(Buffer.from(expectedTx.hash()))) {
        throw new BadRequestException(
          'Signed transaction does not match the generated transaction',
        );
      }
    }

    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      treasuryKeypair,
      String(baseFee),
      innerTx,
      this.networkPassphrase,
    );
    feeBump.sign(treasuryKeypair);

    return feeBump.toEnvelope().toXDR('base64');
  }

  /**
   * Checks whether a Stellar account exists on-chain by attempting to load it.
   */
  private async accountExistsOnChain(address: string): Promise<boolean> {
    try {
      await this.server.loadAccount(address);
      return true;
    } catch {
      return false;
    }
  }

  async isAccountActivated(address: string): Promise<boolean> {
    try {
      const account = await this.server.loadAccount(address);
      const requiredAssets = [this.usdcAsset, this.tesouroAsset].filter(
        (asset): asset is Asset => asset !== null,
      );

      return requiredAssets.every((asset) =>
        account.balances.some(
          (balance) =>
            balance.asset_type !== 'native' &&
            'asset_code' in balance &&
            balance.asset_code === asset.getCode() &&
            balance.asset_issuer === asset.getIssuer(),
        ),
      );
    } catch {
      return false;
    }
  }

  /**
   * Fetches the account balances from the Stellar network.
   * Returns all non-zero balances for the given account.
   */
  async getWalletBalances(
    stellarAddress: string,
  ): Promise<{ asset: string; balance: string }[]> {
    try {
      const account = await this.server.loadAccount(stellarAddress);
      const balances = account.balances
        .filter((b) => {
          const bal = parseFloat(b.balance);
          return bal > 0;
        })
        .map((b) => {
          const isCreditAsset = 'asset_code' in b && 'asset_issuer' in b;
          return {
            asset:
              b.asset_type === 'native'
                ? 'XLM'
                : isCreditAsset
                  ? `${b.asset_code}:${b.asset_issuer}`
                  : 'undefined:undefined',
            balance: b.balance,
          };
        });
      this.logger.log(
        `Wallet balances fetched for ${stellarAddress}: ${balances.length} assets`,
      );
      return balances;
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to fetch balances for ${stellarAddress}: ${getErrorMessage(err) ?? 'undefined'}`,
      );
      return [];
    }
  }
}

function translateStellarError(code: string): string {
  if (code.includes('op_low_reserve')) {
    return 'Saldo insuficiente na conta Treasury para patrocinar reservas. Adicione XLM à conta patrocinadora.';
  }
  if (
    code.includes('op_no_source_account') ||
    code.includes('op_no_destination')
  ) {
    return 'Conta de origem ou destino não encontrada na rede Stellar.';
  }
  if (code.includes('op_already_exists')) {
    return 'A trustline já existe para este ativo.';
  }
  // Account closure. Each of these means the account cannot be merged yet, and the
  // untranslated code tells the user nothing about what to do next.
  if (code.includes('op_cannot_delete')) {
    return 'Não foi possível remover a linha de confiança do ativo. Verifique se há ordens abertas ou participação em pool de liquidez para este ativo na rede.';
  }
  if (code.includes('op_invalid_limit')) {
    return 'A linha de confiança ainda tem saldo. O encerramento precisa varrer o saldo antes de removê-la.';
  }
  if (code.includes('op_has_sub_entries')) {
    return 'A conta ainda tem linhas de confiança, ofertas ou entradas de dados na rede e não pode ser encerrada.';
  }
  if (code.includes('op_is_sponsor')) {
    return 'A conta patrocina reservas de outra conta e não pode ser encerrada antes de revogá-las.';
  }
  if (code.includes('op_dest_full')) {
    return 'A conta da tesouraria não pode receber o saldo restante. Contate o suporte.';
  }
  if (code.includes('op_seq_num_too_far')) {
    return 'O número de sequência da conta está fora da faixa aceita para encerramento.';
  }
  if (code.includes('tx_insufficient_fee')) {
    return 'Taxa de transação insuficiente.';
  }
  if (code.includes('tx_insufficient_balance')) {
    return 'Saldo insuficiente para completar a transação.';
  }
  if (code.includes('tx_bad_auth')) {
    return 'Assinatura inválida. Verifique se o XDR foi assinado corretamente.';
  }
  return code;
}

function parseStellarSubmissionError(err: unknown): {
  response?: Record<string, unknown>;
  transactionCode: string;
  operationCodes: string[];
  rawDetail: string;
} {
  const response = getHorizonResponse(err);
  const extras = getRecordProperty(response, 'extras');
  const resultCodes = getRecordProperty(extras, 'result_codes');
  const transactionCode =
    getStringProperty(resultCodes, 'transaction') ??
    getStringProperty(resultCodes, 'tx') ??
    '';
  const operationCodes = getStringArrayProperty(resultCodes, 'operations');
  const rawDetail =
    transactionCode ||
    operationCodes.join(', ') ||
    getStringProperty(response, 'detail') ||
    getStringProperty(response, 'title') ||
    getErrorMessage(err) ||
    'Unknown error';

  return { response, transactionCode, operationCodes, rawDetail };
}

function getHorizonStatus(error: unknown): number | undefined {
  if (axios.isAxiosError<unknown>(error)) return error.response?.status;
  const response = getRecordProperty(
    isRecord(error) ? error : undefined,
    'response',
  );
  const status = response?.['status'];
  return typeof status === 'number' ? status : undefined;
}

function getHorizonResponse(
  error: unknown,
): Record<string, unknown> | undefined {
  if (axios.isAxiosError<unknown>(error)) {
    return isRecord(error.response?.data) ? error.response.data : undefined;
  }
  const response = getRecordProperty(
    isRecord(error) ? error : undefined,
    'response',
  );
  const data = response?.['data'];
  return isRecord(data) ? data : undefined;
}

function getRecordProperty(
  record: Record<string, unknown> | undefined,
  property: string,
): Record<string, unknown> | undefined {
  const value = record?.[property];
  return isRecord(value) ? value : undefined;
}

function getStringProperty(
  record: Record<string, unknown> | undefined,
  property: string,
): string | undefined {
  const value = record?.[property];
  return typeof value === 'string' ? value : undefined;
}

function getStringArrayProperty(
  record: Record<string, unknown> | undefined,
  property: string,
): string[] {
  const value = record?.[property];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function getErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (!isRecord(error)) return undefined;
  return getStringProperty(error, 'message');
}

function stringifyUnknown(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'symbol'
  ) {
    return String(value);
  }
  if (typeof value === 'function') return '[object Function]';
  return '[object Object]';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
