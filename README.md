# DAMP on Wharfedale

Regulated assets and confidential audit reports on [Wharfedale](https://github.com/WharfedaleBTC/wharfedale),
ported from Blockstream Research's DAMP for Liquid. Experimental: test assets only. Browser
profiles keep disposable test phrases unencrypted.

- **Regulated asset.** Holders transfer without the issuer: each transfer spends the issuer's
  *verifier* output (input 0), whose Simplicity covenant checks the issuer's policy (an
  exact-outpoint blacklist, proved by sorted-Merkle non-membership) and confines every regulated
  output to a holder covenant. Amounts can be confidential; asset IDs stay explicit.
- **Issuer governance.** The issuer's key moves the verifier output to a new policy
  (blacklist update), reissues, or halts transfers. It cannot spend holders' coins.
- **Audit.** Each confidential regulated output carries a proof, checked on chain, that the
  issuer's audit key can recover its amount. The report service (`damp-report`) scans the chain
  and signs supply reports.

Papers: [`papers/damp`](papers/damp) (protocol), [`papers/pgc`](papers/pgc) (audit proofs).

## What changed from Liquid

| | Liquid DAMP | Wharfedale |
|---|---|---|
| Network | `liquid-testnet` / `elements-regtest` | `wharfedale/<genesis hash>`: the chain's genesis is committed by every sighash and by Simplicity's `sig_all_hash` |
| Fee asset | L-BTC | the chain's fee asset (WBTC), the manifest's `policyAsset` |
| Wallet (fees, change) | P2WPKH, SLIP77 blinding, LWK, many addresses | one BIP86 key-path Taproot key, `m/86'/1'/0'/0/0`, blinded with a key from its secret, as the Wharfedale web wallet and the lending app: funding, change and split outputs all pay it. Wallets are recovery phrases kept in the browser (unencrypted, testing only) |
| Toolchain | elements 0.25, SimplicityHL 0.6 | elements 0.27, SimplicityHL 0.9 (the contracts compile unchanged; their program hashes are the same) |
| Fees | ELIP-200 discounted weight | `ceil(ceil(weight/4) · 100 / 1000)` (Wharfedale's mempool minimum is 10 per kvB) |
| Chain data | Esplora / Waterfalls / elementsd RPC | the Wharfedale node's Esplora API |
| Registry | a GitHub repository | a directory the console serves, written only by the registry service (`damp-registry`): it stores an issuer-signed file once the chain backs it |

A transfer weighs about 165 000 WU (the verifier carries 128 KiB of budget padding): about
41 000 vbytes, a fee of about 4 200 base units. Wharfedale's 400 000 WU transaction limit must
not be lowered below DAMP's largest transfers.

## Layout

| Path | |
|---|---|
| `simf/`, `crates/damp-signer/artifacts/simf/` | contracts: `user`, `governance`, `verifier_d4..d6` (sources; flattened by Simplex 0.0.9, compiled at runtime) |
| `crates/damp-core` | policy trees, registry records, audit proofs |
| `crates/damp-signer` | the signer: Rust and WebAssembly (the web app), and the `damp-audit` CLI |
| `crates/damp-indexer`, `crates/damp-report` | the audit report service and its history index |
| `crates/damp-registry` | the registry service: the one writer of the registry directory |
| `apps/web` | the issuer console (issuance, policy, supply, holders, reports) and its WBTC wallet. Its browser modules (`src/lib`) are shared with the Wharfedale web app, which builds them, with the signer, into its holder wallet |
| `registry/` | registry schemas and fixtures |
| `docker/` | the console's image (signer → wasm, Vite, nginx), the registry service's image and the compose file |

The workspace builds against sibling checkouts: `../wharfedale` (its ledger crate runs the chain
test) and `../wharfedale-sdk-rs` (the e2e test's client), as the Wharfedale repositories are laid
out locally.

## Run

```sh
cd ../wharfedale && make run      # the local network: 4 validators, rpc0, web app :8080
cd ../damp && make run            # the DAMP issuer console: http://localhost:8091
```

In the console: create a wallet (or import a recovery phrase: the same phrase is the same wallet in
the Wharfedale web app), request WBTC from the faucet, then **Setup → Create** issues an asset.
Once the issuance confirms, **Publish to the registry** signs the deployment manifest and its first
policy with the issuer key and sends them to the registry service, which stores them and lists the
asset; the console then verifies the published bytes. Blacklist updates publish the same way
(**Policy → Publish**) before you sign them. **Assets** shows the assets this wallet issues and
every asset on the chain.

Holders use the Wharfedale web app (<http://localhost:8080>): **Assets** adds an asset from the
registry, and the wallet then receives it at a holder address and sends it.

### The registry service

`damp-registry` is the registry's one writer (nginx serves the directory read-only at `/registry/`
and forwards `POST /registry/publish` to it). It stores a file only when:

- it is a deployment manifest or a policy snapshot in its canonical bytes, at its own path;
- the deployment is on this chain, and its issuer signed the path and bytes (BIP340, over
  `SHA-256("simplicity-damp/registry-publication/v1" ‖ 0 ‖ path ‖ 0 ‖ content)`);
- the chain backs it: the manifest's genesis anchor is a confirmed output holding the verifier
  asset; a first policy's verifier script holds it in a confirmed transaction; a successor policy
  extends a policy the registry holds (it is published before the governance update that
  activates it).

It can refuse or lose files but cannot make wallets accept false ones: wallets check every file
against the chain again. By default every issuer may publish; set
`DAMP_REGISTRY_ALLOWED_ISSUERS` (comma-separated issuer keys) to admit only some. `make registry`
lists the files, `make publish FILE=… TO=…` puts one in by hand (without the checks), `make stop`
keeps the registry and `make clear` deletes it.

## Signed reports

```sh
cargo build --release -p damp-report -p simplicity-damp-signer --bin damp-report --bin damp-audit
./target/release/damp-report init "$HOME/.damp-audit"
```

The new `~/.damp-audit/config.json` reads the local network's full node
(`http://127.0.0.1:18447`, Esplora; HTTPS or loopback HTTP) and accepts requests from the app at
`http://localhost:8091`. In **Report**, export the issuer's audit credentials, then:

```sh
./target/release/damp-report import-credentials "$HOME/.damp-audit/config.json" ~/Downloads/audit-credentials.json
./target/release/damp-report serve "$HOME/.damp-audit/config.json"
```

Enter `http://127.0.0.1:8778/report` and the token from `~/.damp-audit/access-token` in Report,
generate, and download the signed report. `damp-report verify deployment.json report.json`
checks it offline. The credentials reveal amounts and sign reports but cannot spend: keep them
private (the service stores them mode 600).

## Test

```sh
make test   # Rust: unit tests and the chain test (DAMP through Wharfedale's consensus code, in-process)
make e2e    # against the running network: fresh faucet-funded keys; bootstrap, transfer, blacklist,
            # a refused and a stale transfer of the blacklisted coin, Esplora asset history, a signed report
pnpm install --frozen-lockfile --ignore-scripts && pnpm typecheck && pnpm test   # web app
make wasm   # the signer's WebAssembly module (in Docker), for `pnpm dev` (proxies to :8091)
```

## Protocol limits

Transfers need no issuer approval. Policies block exact outputs, up to 16/32/64 entries (verifier
depths 4/5/6). Transfers support ten regulated inputs and outputs. Issuance and governance keep
every regulated balance locked behind `user.simf`; WBTC fees come from the signer's ordinary
wallet. The issuer's governance branch can end this confinement and audited coverage. Updating
the app does not upgrade deployed verifier outputs.

## Rebuild the contracts

`crates/damp-signer/artifacts/simf/` holds the contracts flattened by Simplex 0.0.9 from `simf/`;
the signer compiles them at runtime with SimplicityHL 0.9. To regenerate them, install Simplex
0.0.9 and the pinned standard library (revision `53b06722830fd85150389976e6b28ea26cc037f7` of
`simplicityhl-std` in `deps/simplicityhl-std`), run `simplex build`, and check
`cargo test -p simplicity-damp-core --test contract_bundle`: the bundle identity hashes the
authored sources, including comments.
