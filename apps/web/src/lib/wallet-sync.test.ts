import { beforeEach, describe, expect, it, vi } from "vitest";

const storedSnapshots = vi.hoisted(() => new Map<string, unknown>());

vi.mock("./store", () => ({
  getWalletSyncRecord: (key: string) => Promise.resolve(storedSnapshots.get(key)),
  putWalletSyncRecord: (key: string, value: unknown) => {
    storedSnapshots.set(key, structuredClone(value));
    return Promise.resolve(key);
  },
  listDeployments: () => Promise.resolve([]),
}));

import type { InspectedUtxo, Utxo } from "./damp-signer";
import {
  assetBalances,
  discoverWalletSnapshot,
  esploraScriptHash,
  feeFundingState,
  issuanceFundingPlan,
  loadWalletSyncSnapshot,
  saveWalletSyncSnapshot,
  selectSpendableUtxos,
  type HolderScript,
  type WalletSyncSnapshot,
} from "./wallet-sync";

const network = `wharfedale/${"02".repeat(32)}`;
const profileId = `${network}:${"aa".repeat(32)}`;
const esploraUrl = "http://esplora.test/esplora";
const policyAsset = "11".repeat(32);
const regulatedAsset = "22".repeat(32);
const walletScript = `5120${"33".repeat(32)}`;
const holderScript = `5120${"44".repeat(32)}`;
const walletAddress = { confidentialAddress: `wfc1${"q".repeat(60)}`, scriptPubkey: walletScript };
const holder: HolderScript = {
  deploymentId: "55".repeat(32),
  derivationIndex: 7,
  ownerPublicKey: "66".repeat(32),
  confidentialAddress: `wfc1${"p".repeat(60)}`,
  scriptPubkey: holderScript,
};
const txid = (byte: string) => byte.repeat(64);
const listed = (id: string, confirmed: boolean, vout = 0) => ({ txid: id, vout, status: confirmed ? { confirmed, block_height: 10, block_hash: txid("b") } : { confirmed } });

type Chain = {
  utxos: Map<string, ReturnType<typeof listed>[]>;
  outspends: Map<string, { spent: boolean; txid?: string } | "missing">;
};

async function fakeEsplora(chain: Chain) {
  const walletHash = await esploraScriptHash(walletScript);
  const holderHash = await esploraScriptHash(holderScript);
  const scripts = new Map([[walletHash, walletScript], [holderHash, holderScript]]);
  const urls: string[] = [];
  const request = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    urls.push(url);
    const path = url.replace(esploraUrl, "");
    const utxo = path.match(/^\/scripthash\/([0-9a-f]{64})\/utxo$/);
    if (utxo) return Response.json(chain.utxos.get(scripts.get(utxo[1]!)!) ?? []);
    if (/^\/tx\/[0-9a-f]{64}\/hex$/.test(path)) return new Response("0200");
    const outspend = path.match(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/);
    if (outspend) {
      const state = chain.outspends.get(`${outspend[1]}:${outspend[2]}`) ?? { spent: false };
      return state === "missing" ? new Response("not found", { status: 404 }) : Response.json(state);
    }
    if (path === "/blocks/tip/height") return new Response("12");
    return new Response("unexpected", { status: 500 });
  });
  return { request, urls };
}

function inspector(amounts: Record<string, { asset: string; amount: string }> = {}) {
  return vi.fn((utxos: Utxo[]) => Promise.resolve(utxos.map((utxo): InspectedUtxo => ({
    txid: utxo.txid,
    vout: utxo.vout,
    assetId: amounts[utxo.txid]?.asset ?? (utxo.holderKey ? regulatedAsset : policyAsset),
    amount: amounts[utxo.txid]?.amount ?? "5000",
    scriptPubkey: utxo.holderKey ? holderScript : walletScript,
    assetConfidential: true,
    valueConfidential: true,
  }))));
}

function discover(request: typeof fetch, inspect: ReturnType<typeof inspector>, previous?: WalletSyncSnapshot) {
  return discoverWalletSnapshot({
    profileId,
    network,
    esploraUrl,
    walletAddress,
    holders: [holder],
    previous,
    request,
    dependencies: { inspect, now: () => "2026-11-26T00:00:00.000Z" },
  });
}

beforeEach(() => storedSnapshots.clear());

describe("wallet synchronization", () => {
  it("reads exactly the wallet script and the holder covenant, then the parents and the tip", async () => {
    const chain: Chain = { utxos: new Map([[walletScript, [listed(txid("a"), true)]], [holderScript, [listed(txid("c"), false, 1)]]]), outspends: new Map() };
    const { request, urls } = await fakeEsplora(chain);
    const inspect = inspector();
    const snapshot = await discover(request, inspect);

    const listings = urls.filter((url) => url.includes("/scripthash/"));
    expect(listings).toHaveLength(2);
    expect(listings).toEqual(expect.arrayContaining([
      `${esploraUrl}/scripthash/${await esploraScriptHash(walletScript)}/utxo`,
      `${esploraUrl}/scripthash/${await esploraScriptHash(holderScript)}/utxo`,
    ]));
    expect(urls).toContain(`${esploraUrl}/tx/${txid("a")}/hex`);
    expect(urls).toContain(`${esploraUrl}/tx/${txid("c")}/hex`);
    expect(inspect).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ txid: txid("a"), walletKey: { branch: 0, index: 0 }, spendable: true }),
      expect.objectContaining({ txid: txid("c"), holderKey: { derivationIndex: 7, ownerPublicKey: holder.ownerPublicKey }, spendable: false }),
    ]));
    expect(snapshot).toMatchObject({ version: 5, profileId, network, tipHeight: 12, walletAddress, holders: [holder] });
    expect(snapshot.utxos).toEqual([
      expect.objectContaining({ source: "wallet", txid: txid("a"), status: "confirmed", walletKey: { branch: 0, index: 0 } }),
      expect.objectContaining({ source: "holder", txid: txid("c"), status: "unconfirmed", deploymentId: holder.deploymentId }),
    ]);
  });

  it("reuses known outputs, then marks spent (also in the mempool) and dropped ones", async () => {
    const chain: Chain = { utxos: new Map([[walletScript, [listed(txid("a"), true), listed(txid("d"), false)]]]), outspends: new Map() };
    const { request, urls } = await fakeEsplora(chain);
    const inspect = inspector();
    const first = await discover(request, inspect);

    urls.length = 0;
    inspect.mockClear();
    chain.utxos.set(walletScript, [listed(txid("a"), true)]);
    const unchanged = await discover(request, inspect, { ...first, utxos: [...first.utxos] });
    expect(inspect).not.toHaveBeenCalled();
    expect(urls.some((url) => url.endsWith("/hex"))).toBe(false);
    expect(unchanged.utxos.find((utxo) => utxo.txid === txid("d"))?.status).toBe("unconfirmed");

    chain.utxos.set(walletScript, []);
    chain.outspends.set(`${txid("a")}:0`, { spent: true, txid: txid("e") });
    chain.outspends.set(`${txid("d")}:0`, "missing");
    const after = await discover(request, inspect, first);
    expect(after.utxos.find((utxo) => utxo.txid === txid("a"))).toMatchObject({ status: "spent", spentBy: txid("e") });
    expect(after.utxos.find((utxo) => utxo.txid === txid("d"))).toMatchObject({ status: "orphaned" });
    expect(assetBalances(after)).toEqual([]);
  });

  it("rejects an outpoint listed under two scripts", async () => {
    const chain: Chain = { utxos: new Map([[walletScript, [listed(txid("a"), true)]], [holderScript, [listed(txid("a"), true)]]]), outspends: new Map() };
    const { request } = await fakeEsplora(chain);
    await expect(discover(request, inspector())).rejects.toThrow(/two wallet scripts/);
  });

  it("persists one snapshot per wallet and network", async () => {
    const chain: Chain = { utxos: new Map([[walletScript, [listed(txid("a"), true)]]]), outspends: new Map() };
    const { request } = await fakeEsplora(chain);
    const snapshot = await discover(request, inspector());
    await saveWalletSyncSnapshot(snapshot);
    await expect(loadWalletSyncSnapshot(profileId, network)).resolves.toEqual(snapshot);
    await expect(loadWalletSyncSnapshot(`${network}:${"bb".repeat(32)}`, network)).resolves.toBeUndefined();
  });

  it("uses SHA-256(scriptPubKey) in digest order, not reversed", async () => {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from([0x51])))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    await expect(esploraScriptHash("51")).resolves.toBe(digest);
    expect(digest).not.toBe(digest.match(/../g)!.reverse().join(""));
  });
});

describe("balances and funding", () => {
  async function walletWith(coins: Array<{ id: string; confirmed: boolean; amount?: string; asset?: string }>) {
    const chain: Chain = { utxos: new Map([[walletScript, coins.map((coin) => listed(coin.id, coin.confirmed))]]), outspends: new Map() };
    const { request } = await fakeEsplora(chain);
    return discover(request, inspector(Object.fromEntries(coins.map((coin) => [coin.id, { asset: coin.asset ?? policyAsset, amount: coin.amount ?? "5000" }]))));
  }

  it("aggregates confirmed and pending balances and selects only confirmed coins", async () => {
    const snapshot = await walletWith([{ id: txid("1"), confirmed: true }, { id: txid("2"), confirmed: false, asset: regulatedAsset, amount: "7" }]);
    expect(assetBalances(snapshot)).toEqual([
      { assetId: policyAsset, confirmed: 5000n, pending: 0n, confirmedUtxos: 1, pendingUtxos: 0 },
      { assetId: regulatedAsset, confirmed: 0n, pending: 7n, confirmedUtxos: 0, pendingUtxos: 1 },
    ]);
    expect(selectSpendableUtxos(snapshot, policyAsset, "wallet")).toEqual([expect.objectContaining({ txid: txid("1"), walletKey: { branch: 0, index: 0 } })]);
    expect(feeFundingState({ snapshot, assetId: policyAsset, minimum: 1_500n })).toBe("ready");
    expect(feeFundingState({ snapshot, assetId: regulatedAsset })).toBe("pending");
    expect(feeFundingState({ snapshot, assetId: "33".repeat(32) })).toBe("unfunded");
    expect(feeFundingState({ snapshot, assetId: policyAsset, syncError: "offline" })).toBe("error");
    expect(feeFundingState({ assetId: policyAsset })).toBe("loading");
  });

  it("needs two confirmed coins for issuance and offers a split when there is one", async () => {
    const two = await walletWith([{ id: txid("4"), confirmed: true }, { id: txid("5"), confirmed: true }]);
    expect(issuanceFundingPlan({ snapshot: two, assetId: policyAsset })).toMatchObject({ confirmedOutputs: 2, ready: true, faucetOutputs: 0, splitOffer: false });

    const one = await walletWith([{ id: txid("8"), confirmed: true }]);
    expect(issuanceFundingPlan({ snapshot: one, assetId: policyAsset })).toMatchObject({ ready: false, splitOffer: true, splitCandidate: { txid: txid("8"), vout: 0, amount: "5000" } });

    const small = await walletWith([{ id: txid("9"), confirmed: true, amount: "4999" }]);
    expect(issuanceFundingPlan({ snapshot: small, assetId: policyAsset })).toMatchObject({ splitOffer: false, faucetOutputs: 1 });

    const pending = await walletWith([{ id: txid("6"), confirmed: true }, { id: txid("7"), confirmed: false }]);
    expect(issuanceFundingPlan({ snapshot: pending, assetId: policyAsset })).toMatchObject({ ready: false, projectedReady: true, faucetOutputs: 0 });
  });
});
