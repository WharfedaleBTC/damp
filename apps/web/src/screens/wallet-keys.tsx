import { useEffect, useState, type CSSProperties } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";

import { AppShell } from "../components/ui";
import { generateMnemonic, validatePhrase } from "../lib/damp-signer";
import { userFacingError } from "../lib/domain";
import { normalizePhrase, suggestedWalletName, useWallets, wallets } from "../lib/wallets";

/** Same key and addresses as the Wharfedale web wallet for the same phrase. */
const keyHint = "BIP39, key at m/86′/1′/0′/0/0: the same wallet as the Wharfedale web app for this phrase. Stored unencrypted in this browser: testing only.";

export function Phrase({ phrase }: { phrase: string }) {
  return (
    <ol className="phrase" aria-label="Recovery phrase" key={phrase}>
      {phrase.split(" ").map((word, index) => (
        <li key={index} style={{ "--i": index } as CSSProperties}>
          <span className="n">{String(index + 1).padStart(2, "0")}</span>
          <span className="w">{word}</span>
        </li>
      ))}
    </ol>
  );
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function WalletNew() {
  const { store } = useWallets();
  const navigate = useNavigate();
  const [phrase, setPhrase] = useState<string>();
  const [name, setName] = useState(() => suggestedWalletName(store));
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string>();

  async function fresh() {
    setSaved(false);
    setCopied(false);
    setError(undefined);
    try {
      setPhrase(await generateMnemonic());
    } catch (failure) {
      setError(userFacingError(failure));
    }
  }
  useEffect(() => {
    void fresh();
  }, []);

  function create() {
    if (!phrase) return;
    try {
      wallets.add({ name, phrase });
      void navigate({ to: "/wallet" });
    } catch (failure) {
      setError(userFacingError(failure));
    }
  }

  return (
    <AppShell section="Wallet — New" title="Your recovery phrase" back={{ to: "/wallet", label: "Wallet" }} lede="Write these 12 words down, in order. They restore this wallet, and its holder and issuer keys, in any browser.">
      <div className="split">
        <div className="split__main stack-lg">
          {phrase ? <Phrase phrase={phrase} /> : <div className="sealed on-dark"><span className="label">{error ? "Could not create a phrase" : "Creating a phrase…"}</span></div>}
          <div className="button-row">
            <button className="button secondary" type="button" disabled={!phrase} onClick={async () => setCopied(await copyText(phrase!))}>{copied ? "Copied" : "Copy words"}</button>
            <button className="button secondary" type="button" onClick={() => void fresh()}>New phrase</button>
          </div>
        </div>
        <div className="split__aside sticky stack-lg">
          <span className="label label--mark">Save it</span>
          <div className="field">
            <label htmlFor="wallet-name">Wallet name</label>
            <input id="wallet-name" className="input" maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
            I wrote the words down in order
          </label>
          {error && <p className="notice notice--danger" role="alert">{error}</p>}
          <button className="button primary button--lg button--full" type="button" disabled={!phrase || !saved || !name.trim()} onClick={create}>
            Create wallet <ArrowRight size={16} aria-hidden="true" />
          </button>
          <p className="hint">{keyHint}</p>
        </div>
      </div>
    </AppShell>
  );
}

export function WalletImport() {
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [name, setName] = useState("imported");
  const [error, setError] = useState<string>();
  const [check, setCheck] = useState<{ phrase: string; valid: boolean }>();
  const normalized = normalizePhrase(text);
  const words = normalized ? normalized.split(" ").length : 0;
  const valid = check?.phrase === normalized && check.valid;

  useEffect(() => {
    if (!normalized) return;
    let current = true;
    const timer = window.setTimeout(() => {
      validatePhrase(normalized)
        .then(() => current && setCheck({ phrase: normalized, valid: true }))
        .catch(() => current && setCheck({ phrase: normalized, valid: false }));
    }, 250);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [normalized]);

  async function importWallet() {
    setError(undefined);
    try {
      const phrase = await validatePhrase(text);
      wallets.add({ name, phrase });
      void navigate({ to: "/wallet" });
    } catch (failure) {
      setError(userFacingError(failure));
    }
  }

  return (
    <AppShell section="Wallet — Import" title="Import a wallet" back={{ to: "/wallet", label: "Wallet" }} lede="From its recovery phrase. It stays in this browser.">
      <div className="split">
        <div className="split__main stack-lg">
          <div className="field">
            <label htmlFor="wallet-phrase">12 or 24 words, separated by spaces</label>
            <textarea id="wallet-phrase" className="textarea" rows={5} value={text} spellCheck={false} autoComplete="off" autoCapitalize="none" onChange={(event) => setText(event.target.value)} />
            {words > 0 && (
              <span className={valid ? "badge badge--signal" : "badge"} role="status">
                {words} words · {valid ? "checksum valid" : check?.phrase === normalized ? "not a valid phrase" : "not a valid phrase yet"}
              </span>
            )}
          </div>
          <p className="hint">Key files and hex secrets are not supported: DAMP derives its holder and issuer keys from the phrase.</p>
        </div>
        <div className="split__aside sticky stack-lg">
          <span className="label label--mark">Name it</span>
          <div className="field">
            <label htmlFor="wallet-import-name">Wallet name</label>
            <input id="wallet-import-name" className="input" maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          {error && <p className="notice notice--danger" role="alert">{error}</p>}
          <button className="button primary button--lg button--full" type="button" disabled={!name.trim() || !valid} onClick={() => void importWallet()}>
            Import <ArrowRight size={16} aria-hidden="true" />
          </button>
          <p className="hint">{keyHint}</p>
        </div>
      </div>
    </AppShell>
  );
}

export function WalletBackup() {
  const { active } = useWallets();
  const navigate = useNavigate();
  const [revealed, setRevealed] = useState(false);
  useEffect(() => setRevealed(false), [active?.name]);
  if (!active) {
    return (
      <AppShell section="Wallet — Back up" title="No wallet yet" back={{ to: "/wallet", label: "Wallet" }} lede="Create or import a wallet first.">
        <div className="button-row"><Link className="button primary" to="/wallet/new">Create a wallet</Link><Link className="button secondary" to="/wallet/import">Import a wallet</Link></div>
      </AppShell>
    );
  }
  return (
    <AppShell section="Wallet — Back up" title={`Back up ${active.name}`} back={{ to: "/wallet", label: "Wallet" }} lede="Anyone who sees the recovery phrase can spend this wallet and act as its issuer. Reveal it only where nobody is watching.">
      <div className="part">
        <div className="part__head">
          <span className="index-no">01</span>
          <h2 className="h2">Recovery phrase</h2>
          <p className="hint">Restores this wallet, its holder and its issuer keys anywhere.</p>
        </div>
        <div className="part__body">
          {revealed ? <Phrase phrase={active.phrase} /> : (
            <div className="sealed on-dark">
              <span className="label">{active.phrase.split(" ").length} words, sealed</span>
              <button className="button accent" type="button" onClick={() => setRevealed(true)}>Reveal phrase</button>
            </div>
          )}
        </div>
      </div>
      <div className="part">
        <div className="part__head">
          <span className="index-no">02</span>
          <h2 className="h2">Remove from this browser</h2>
          <p className="hint">Funds stay on chain; import the phrase again to restore it.</p>
        </div>
        <div className="part__body">
          <button
            className="button danger button--lg"
            type="button"
            onClick={() => {
              if (!window.confirm(`Remove ${active.name} from this browser? Without its recovery phrase it can't be restored.`)) return;
              wallets.remove(active.name);
              void navigate({ to: "/wallet" });
            }}
          >
            Remove {active.name}
          </button>
        </div>
      </div>
    </AppShell>
  );
}
