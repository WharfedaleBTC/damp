import { beforeEach, describe, expect, it, vi } from "vitest";

const freed = vi.hoisted(() => new Set<string>());
const instances = vi.hoisted(() => ({ next: 0 }));

vi.mock("../generated/damp-signer/simplicity_damp_signer", () => ({
  default: vi.fn(() => Promise.resolve()),
  DampSigner: class FakeDampSigner {
    readonly fingerprint: string;
    readonly walletScript: string;
    readonly key: string;
    constructor(readonly mnemonic: string, readonly network: string) {
      if (mnemonic.includes("invalid")) throw new Error("invalid mnemonic");
      this.fingerprint = mnemonic.includes("bob") ? "11223344" : "aabbccdd";
      this.walletScript = `5120${(mnemonic.includes("bob") ? "22" : "11").repeat(32)}`;
      this.key = `${mnemonic}:${++instances.next}`;
    }
    info() { return { fingerprint: this.fingerprint }; }
    deriveWalletAddress(branch: number, index: number) {
      if (freed.has(this.key)) throw new Error("freed signer");
      return { sdk: "test", branch, index, derivationPath: `m/86'/1'/0'/${branch}/${index}`, confidentialAddress: `wfc1-${this.fingerprint}-${branch}-${index}`, scriptPubkey: this.walletScript };
    }
    free() { freed.add(this.key); }
  },
  generateMnemonic: vi.fn(() => "generated words"),
}));

const alice = "alice abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const bob = "bob abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

async function load() {
  vi.resetModules();
  const signer = await import("./damp-signer");
  const store = await import("./wallets");
  store.resetWalletCache();
  return { signer, store };
}

async function settled(signer: typeof import("./damp-signer")) {
  await vi.waitFor(() => expect(signer.signerSnapshot().opening).toBeFalsy());
}

describe("the active browser wallet's signer", () => {
  beforeEach(() => {
    localStorage.clear();
    freed.clear();
    instances.next = 0;
  });

  it("opens the active wallet, follows switches and removal, and frees replaced signers", async () => {
    const { signer, store } = await load();
    const stop = signer.startWalletSigner();
    expect(signer.signerSnapshot()).toEqual({ connected: false, walletReady: false });

    store.wallets.add({ name: "alice", phrase: alice });
    await settled(signer);
    const aliceState = signer.signerSnapshot();
    expect(aliceState).toMatchObject({ connected: true, walletName: "alice", fingerprint: "aabbccdd", walletReady: false });
    expect(aliceState.profileId).toMatch(/^wharfedale\/(02){32}:[0-9a-f]{64}$/);
    expect((await signer.deriveWalletAddress()).derivationPath).toBe("m/86'/1'/0'/0/0");
    expect(signer.markSignerWalletReady(aliceState.profileId!, aliceState.network!)).toBe(true);

    store.wallets.add({ name: "bob", phrase: bob });
    await settled(signer);
    expect(signer.signerSnapshot()).toMatchObject({ walletName: "bob", fingerprint: "11223344", walletReady: false });
    expect(signer.signerSnapshot().profileId).not.toBe(aliceState.profileId);
    expect(freed.size).toBe(1);

    store.wallets.select("alice");
    await settled(signer);
    expect(signer.signerSnapshot().profileId).toBe(aliceState.profileId);

    store.wallets.remove("alice");
    store.wallets.remove("bob");
    await settled(signer);
    expect(signer.signerSnapshot()).toEqual({ connected: false, walletReady: false });
    expect(() => signer.requireSigner()).toThrow(/Open a wallet/);
    stop();
  });

  it("reopens the stored active wallet after a reload", async () => {
    localStorage.setItem("damp.wallets.v1", JSON.stringify({ active: "bob", wallets: [{ name: "alice", phrase: alice }, { name: "bob", phrase: bob }] }));
    const { signer } = await load();
    const stop = signer.startWalletSigner();
    await vi.waitFor(() => expect(signer.signerSnapshot()).toMatchObject({ connected: true, walletName: "bob" }));
    stop();
  });

  it("opens a host app's wallet when given another wallet source", async () => {
    const { signer } = await load();
    let active: { name: string; phrase: string } | null = null;
    const listeners = new Set<() => void>();
    signer.setSignerWalletSource({
      active: () => active,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const stop = signer.startWalletSigner();
    expect(signer.signerSnapshot()).toEqual({ connected: false, walletReady: false });
    active = { name: "host", phrase: bob };
    listeners.forEach((listener) => listener());
    await settled(signer);
    expect(signer.signerSnapshot()).toMatchObject({ connected: true, walletName: "host", fingerprint: "11223344" });
    stop();
    expect(listeners.size).toBe(0);
  });

  it("validates recovery phrases with the signer", async () => {
    const { signer } = await load();
    await expect(signer.validatePhrase(`  ${alice.toUpperCase()} `)).resolves.toBe(alice);
    await expect(signer.validatePhrase("one two three")).rejects.toThrow(/12, 15, 18, 21 or 24 words/);
    await expect(signer.validatePhrase(`invalid ${alice.split(" ").slice(1).join(" ")}`)).rejects.toThrow(/Not a valid recovery phrase/);
  });
});
