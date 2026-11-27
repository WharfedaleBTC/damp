import { useEffect, useState, type ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";

import { activeNavigationTarget, allNavigationItems, contextualDocumentTitle, navigation } from "../lib/navigation";
import { shortHash } from "../lib/domain";
import { ClipboardCopyButton } from "./copyable-address";
import { WalletChip } from "./wallet-chip";

function Logo() {
  return (
    <Link to="/assets" className="logo" aria-label="DAMP on Wharfedale, your assets">
      <span className="logo__mark" aria-hidden="true">D</span>
      <span className="logo__name">DAMP</span>
      <span className="logo__sub">on Wharfedale</span>
    </Link>
  );
}

function useActiveTarget() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  return { path, active: activeNavigationTarget(path, allNavigationItems()) };
}

function PrimaryNav() {
  const { active } = useActiveTarget();
  return (
    <nav className="primary-nav" aria-label="Main">
      {navigation.map((group) => (
        <div className="nav-group" key={group.label}>
          <span className="nav-group__label">{group.label}</span>
          {group.items.map((item) => (
            <Link key={item.to} to={item.to} className="nav-link" aria-current={active === item.to ? "page" : undefined}>
              {item.label}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}

function Menu({ close }: { close: () => void }) {
  const { active } = useActiveTarget();
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [close]);
  return (
    <div id="menu" className="menu on-dark" role="dialog" aria-modal="true" aria-label="Menu">
      {navigation.map((group) => (
        <nav key={group.label} className="menu__group" aria-label={group.label}>
          <span className="label">{group.label}</span>
          {group.items.map((item) => (
            <Link key={item.to} to={item.to} className="menu__link" aria-current={active === item.to ? "page" : undefined} onClick={close}>
              {item.label}
            </Link>
          ))}
        </nav>
      ))}
    </div>
  );
}

/**
 * The page frame: the header (wordmark, navigation and the wallet chip), a masthead and the page body.
 */
export function AppShell({
  children,
  section,
  title,
  lede,
  aside,
  back,
}: {
  children: ReactNode;
  section: string;
  title: string;
  lede?: ReactNode;
  aside?: ReactNode;
  back?: { to: string; label: string };
}) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const [menu, setMenu] = useState(false);
  useEffect(() => setMenu(false), [path]);
  useEffect(() => {
    document.title = contextualDocumentTitle(title);
  }, [title]);
  return (
    <>
      <a className="skip-link" href="#content">Skip to content</a>
      <header className="site-header">
        <div className="site-header__bar">
          <Logo />
          <div className="header-tools">
            <WalletChip />
            <button type="button" className="menu-toggle" aria-expanded={menu} aria-controls="menu" aria-label={menu ? "Close menu" : "Open menu"} onClick={() => setMenu(!menu)}>
              <span className="menu-toggle__bar" />
              <span className="menu-toggle__bar" />
            </button>
          </div>
        </div>
        <div className="site-header__nav"><PrimaryNav /></div>
      </header>
      {menu && <Menu close={() => setMenu(false)} />}
      <main id="content" className="main">
        <Masthead section={section} title={title} lede={lede} aside={aside} back={back} />
        <div className="shell page-body">{children}</div>
      </main>
      <footer className="site-footer">
        <div className="shell site-footer__row">
          <span>DAMP · regulated confidential assets on Wharfedale. Wallets are stored unencrypted in this browser: testing only.</span>
          <a className="text-link" href="https://github.com/WharfedaleBTC/damp" target="_blank" rel="noreferrer">Protocol source ↗</a>
        </div>
      </footer>
    </>
  );
}

export function Masthead({ section, title, lede, aside, back }: { section: string; title: string; lede?: ReactNode; aside?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <header className="masthead shell">
      <div className="masthead__grid">
        <div className="masthead__main">
          {back && <Link to={back.to} className="back"><ArrowLeft size={16} aria-hidden="true" /> {back.label}</Link>}
          <span className="label label--mark">{section}</span>
          <h1 className="masthead__title">{title}</h1>
          {lede && <div className="masthead__lede">{lede}</div>}
        </div>
        {aside && <div className="masthead__aside">{aside}</div>}
      </div>
      <div className="masthead__rule" aria-hidden="true" />
    </header>
  );
}

/** A section's heading: an accent-marked mono label, a title, an optional aside. */
export function SectionHeading({ label, title, aside }: { label?: string; title: string; aside?: ReactNode }) {
  return (
    <div className="section-head">
      <div className="section-head__main">
        {label && <span className="label label--mark">{label}</span>}
        <h2 className="section-head__title">{title}</h2>
      </div>
      {aside && <div className="section-head__aside">{aside}</div>}
    </div>
  );
}

export type BadgeTone = "neutral" | "good" | "warn" | "danger" | "blue";

/** A calm status badge: signal = good, amber = pending, danger = blocked. */
export function Pill({ children, tone = "neutral" }: { children: ReactNode; tone?: BadgeTone }) {
  const variant = tone === "good" ? " badge--signal" : tone === "warn" ? " badge--caution" : tone === "danger" ? " badge--danger" : tone === "blue" ? " badge--mine" : "";
  return <span className={`badge${variant}`}>{tone !== "neutral" && tone !== "blue" && <span className="badge__dot" aria-hidden="true" />}{children}</span>;
}

/** Technical detail (hashes, roots, outpoints) behind a disclosure. */
export function TechnicalDetails({ children, label = "Details" }: { children: ReactNode; label?: string }) {
  return (
    <details className="details">
      <summary>{label}</summary>
      <div className="details__body">{children}</div>
    </details>
  );
}

/** A hash, address or outpoint: mono, shortened, with the full value on hover and a copy button. */
export function Hash({ value, label = "value", start = 10, end = 8, full = false }: { value: string; label?: string; start?: number; end?: number; full?: boolean }) {
  return (
    <span className="hash">
      <code title={value}>{full ? value : shortHash(value, start, end)}</code>
      <ClipboardCopyButton value={value} accessibleLabel={`Copy ${label}`} idleLabel="Copy" className="copy-button" />
    </span>
  );
}

/** Definition rows (mono term, value) for detail disclosures. */
export function DetailList({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="dl">
      {rows.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}
    </dl>
  );
}
