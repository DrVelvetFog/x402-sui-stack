/**
 * Shared helpers for the x402-on-Sui quickstart.
 *
 * The payment-building path (buildPayment) is adapted from the facilitator's own
 * end-to-end test (sui-x402-facilitator/scripts/e2e.ts) — the proven happy path.
 * The on-chain recompute is the x402-conformance net-balance check (the
 * transaction's balance changes), read from Sui's public GraphQL endpoint, so
 * "verify" means the same thing here as in the tooling.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SuiGrpcClient } from "@mysten/sui/grpc";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { getFaucetHost, requestSuiFromFaucetV3 } from "@mysten/sui/faucet";
import { fromBase64, normalizeStructTag, toBase64 } from "@mysten/sui/utils";

export const SUI = "0x2::sui::SUI";
export const USDC =
  "0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC"; // testnet
export const USDC_MAINNET =
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
export const TESTNET_RPC = "https://fullnode.testnet.sui.io:443";
export const MAINNET_RPC = "https://fullnode.mainnet.sui.io:443";
export const TESTNET_GRAPHQL = "https://graphql.testnet.sui.io/graphql";
export const MAINNET_GRAPHQL = "https://graphql.mainnet.sui.io/graphql";

const isMainnet = (network: string) => network === "sui:mainnet";
export const rpcFor = (network: string) => (isMainnet(network) ? MAINNET_RPC : TESTNET_RPC);
export const graphqlFor = (network: string) => (isMainnet(network) ? MAINNET_GRAPHQL : TESTNET_GRAPHQL);
export const usdcFor = (network: string) => (isMainnet(network) ? USDC_MAINNET : USDC);

export type Requirements = {
  scheme: "exact";
  network: string;
  amount: string; // atomic units, as a string
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
};
export type SignedPayment = { transaction: string; signature: string };

const secretsDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  ".secrets",
);

export function getClient(network = "sui:testnet"): SuiGrpcClient {
  return new SuiGrpcClient({
    baseUrl: process.env.SUI_RPC ?? rpcFor(network),
    network: isMainnet(network) ? "mainnet" : "testnet",
  });
}

/** Load (or create) a persisted testnet keypair under .secrets/ (gitignored). */
export function loadKeypair(name: string): Ed25519Keypair {
  const file = path.join(secretsDir, `${name}.key`);
  if (fs.existsSync(file)) return Ed25519Keypair.fromSecretKey(fs.readFileSync(file, "utf8").trim());
  fs.mkdirSync(secretsDir, { recursive: true });
  const kp = new Ed25519Keypair();
  fs.writeFileSync(file, kp.getSecretKey(), { mode: 0o600 });
  return kp;
}

/** Best-effort testnet SUI faucet so the payer has gas (and SUI to spend). */
export async function ensureGas(
  client: SuiGrpcClient,
  addr: string,
  network = "sui:testnet",
): Promise<bigint> {
  let bal = BigInt((await client.core.getBalance({ owner: addr })).balance.balance);
  if (bal >= 50_000_000n) return bal;
  if (isMainnet(network)) {
    if (bal < 10_000_000n)
      throw new Error(`payer ${addr} has no mainnet SUI for gas (${bal} MIST) — fund it; there is no mainnet faucet`);
    return bal;
  }
  try {
    await requestSuiFromFaucetV3({ host: getFaucetHost("testnet"), recipient: addr });
    await new Promise((r) => setTimeout(r, 3000));
    bal = BigInt((await client.core.getBalance({ owner: addr })).balance.balance);
  } catch (e: any) {
    if (bal < 10_000_000n) throw new Error(`payer ${addr} is dry and the faucet refused: ${e?.message ?? e}`);
  }
  return bal;
}

/**
 * Build + sign a payment of `amount` of `asset` from `payer` to `to`, with the
 * ValidDuring expiration (current epoch → next) the facilitator requires.
 */
export async function buildPayment(
  client: SuiGrpcClient,
  payer: Ed25519Keypair,
  to: string,
  amount: bigint,
  asset: string,
): Promise<SignedPayment> {
  const tx = new Transaction();
  tx.setSender(payer.toSuiAddress());
  const [state, chainRes] = await Promise.all([
    client.core.getCurrentSystemState(),
    client.core.getChainIdentifier(),
  ]);
  const epoch = BigInt(state.systemState.epoch);
  tx.setExpiration({
    ValidDuring: {
      minEpoch: String(epoch),
      maxEpoch: String(epoch + 1n),
      minTimestamp: null,
      maxTimestamp: null,
      chain: chainRes.chainIdentifier,
      nonce: Math.floor(Math.random() * 4294967296),
    },
  });
  if (asset === SUI) {
    const [coin] = tx.splitCoins(tx.gas, [amount]);
    tx.transferObjects([coin], to);
  } else {
    const coins = await client.core.listCoins({ owner: payer.toSuiAddress(), coinType: asset });
    const total = coins.objects.reduce((s, c) => s + BigInt(c.balance), 0n);
    if (total < amount) {
      throw new Error(
        `payer ${payer.toSuiAddress()} holds ${total} of ${asset}, needs ${amount} — fund testnet USDC at https://faucet.circle.com`,
      );
    }
    const [first, ...rest] = coins.objects;
    if (rest.length && BigInt(first.balance) < amount) {
      tx.mergeCoins(tx.object(first.objectId), rest.map((c) => tx.object(c.objectId)));
    }
    const [coin] = tx.splitCoins(tx.object(first.objectId), [amount]);
    tx.transferObjects([coin], to);
  }
  const bytes = await tx.build({ client });
  const { signature } = await payer.signTransaction(bytes);
  return { transaction: toBase64(bytes), signature };
}

/** x402 carries JSON in HTTP headers as base64. */
export const encodeHeader = (obj: unknown): string =>
  toBase64(new TextEncoder().encode(JSON.stringify(obj)));
export const decodeHeader = <T>(b64: string): T =>
  JSON.parse(new TextDecoder().decode(fromBase64(b64))) as T;

/**
 * Independent on-chain recompute: net `asset` credited to `payTo` by `digest`,
 * from the transaction's balance changes on Sui's public GraphQL endpoint — the
 * same check the conformance MCP makes. "Don't trust the operator, recompute it."
 */
export async function onchainNetToPayTo(
  graphqlUrl: string,
  digest: string,
  payTo: string,
  asset: string,
): Promise<bigint> {
  const query = `query ($d: String!) { transaction(digest: $d) { effects {
    balanceChanges { nodes { owner { address } amount coinType { repr } } } } } }`;
  // GraphQL indexes a few seconds behind the fullnode, so wait for the transaction to appear.
  let tx: any = null;
  for (let i = 0; i < 30 && !tx; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1000));
    const res = await fetch(graphqlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { d: digest } }),
    });
    tx = ((await res.json()) as any)?.data?.transaction;
  }
  const bc: any[] = tx?.effects?.balanceChanges?.nodes ?? [];
  const coinType = normalizeStructTag(asset);
  let net = 0n;
  for (const c of bc) {
    if ((c?.owner?.address ?? "").toLowerCase() === payTo.toLowerCase() &&
        normalizeStructTag(c?.coinType?.repr ?? "0x0::x::X") === coinType) {
      net += BigInt(c.amount);
    }
  }
  return net;
}

export const explorerUrl = (network: string, digest: string) =>
  isMainnet(network)
    ? `https://suivision.xyz/txblock/${digest}`
    : `https://testnet.suivision.xyz/txblock/${digest}`;
export const short = (s: string) => (s && s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s);
