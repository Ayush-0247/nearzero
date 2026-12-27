import { createContext, useContext, useEffect, useId, useState, useSyncExternalStore } from "react";
import { type IconName, iconInner } from "../../lib/icons.ts";
import type { AgentState, AgentStore } from "./store.ts";

/** The chat's store for its components, and the console's line icons drawn in React. */

export const StoreContext = createContext<AgentStore | null>(null);

export function useStore(): AgentStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("The Agent chat's store is missing.");
  return store;
}

/** A slice of the state; the component renders again only when that slice changes. */
export function useAgent<T>(selector: (state: AgentState) => T): T {
  const store = useStore();
  const read = () => selector(store.state);
  return useSyncExternalStore(store.subscribe, read, read);
}

/** Starts at the time of the first paint (so hydration matches), then follows the clock. */
export function useNow(): Date {
  const renderedAt = useAgent((state) => state.renderedAt);
  const [now, setNow] = useState(() => new Date(renderedAt));
  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The ⓘ of components/ui/InfoTip.astro for these parts: client/infotip.ts opens and places it. */
export function Tip({ label, text }: { label: string; text: string }) {
  const id = useId();
  return (
    <span className="nz-infotip" data-infotip="">
      <button
        type="button"
        className="nz-infotip-button"
        aria-label={label}
        aria-describedby={id}
        aria-expanded="false"
        data-infotip-button=""
      >
        <Icon name="info" size={12} />
      </button>
      <span
        className="nz-infotip-bubble"
        id={id}
        role="tooltip"
        popover="manual"
        data-infotip-bubble=""
      >
        {text}
      </span>
    </span>
  );
}

export function Icon({
  name,
  label,
  size = 16,
}: {
  name: IconName;
  label?: string;
  size?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={label ? undefined : "true"}
      role={label ? "img" : undefined}
      aria-label={label}
      focusable="false"
      // The icon set is the console's own fixed markup (lib/icons.ts), never text from outside.
      // biome-ignore lint/security/noDangerouslySetInnerHtml: trusted, built-in SVG paths.
      dangerouslySetInnerHTML={{ __html: iconInner(name) }}
    />
  );
}

/** A path inside this workspace's console ("/acme/dashboard/settings/…"). */
export function workspacePath(workspace: string, path: string): string {
  if (path.startsWith(`/${workspace}/`)) return path;
  return `/${workspace}${path.startsWith("/") ? path : `/${path}`}`;
}
