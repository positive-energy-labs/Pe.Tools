/**
 * How prose draws what `linkTarget` decided: one renderer per kind, and only `text` draws no
 * anchor. The raw href or src never reaches the DOM; each anchor's `href` is the classifier's
 * final URL, and its plain-click handler opens that same value.
 */
import { createContext, useContext, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { useCopy } from "@pe/kit/lib/use-copy";
import { useShellNavigation } from "#/shell/kernel-root";
import { useDestination } from "#/navigation/state";
import { openFullWindow } from "#/navigation/surface-host";
import { useSessionAddress } from "#/chat/session-address";
import { imageTarget, linkTarget, type LinkScope, type LinkTarget } from "./link-target";

/**
 * Where the prose is drawn, provided by the surface that draws `Markdown`. A chat knows its engine
 * environment (none yet in a draft); a reply notice is a card outside the app, so every internal
 * link hands off to the full window. Prose drawn under neither is a programming error.
 */
export type ProseSurface = { kind: "chat"; environment: string | null } | { kind: "notice" };

export const ProseSurfaceOf = createContext<ProseSurface | null>(null);

function useScope(): [ProseSurface, LinkScope] {
  const surface = useContext(ProseSurfaceOf);
  if (!surface) throw Error("Prose links need a ProseSurfaceOf provider (chat or notice)");
  const frontend = typeof window === "undefined" ? "http://localhost/" : window.location.href;
  return [surface, { frontend, environment: surface.kind === "chat" ? surface.environment : null }];
}

export function ProseLink({ node: _node, href, children }: React.ComponentProps<"a"> & ExtraProps) {
  const [surface, scope] = useScope();
  return (
    <LinkOf target={linkTarget(href, scope)} surface={surface}>
      {children}
    </LinkOf>
  );
}

/** Only a same-origin Page asset loads by itself; any other image is its link, labelled by alt. */
export function ProseImage({ node: _node, src, alt }: React.ComponentProps<"img"> & ExtraProps) {
  const [surface, scope] = useScope();
  const target = imageTarget(typeof src === "string" ? src : undefined, scope);
  if (target.kind === "asset") return <img src={target.src} alt={alt ?? ""} />;
  return (
    <LinkOf target={target} surface={surface}>
      {alt || "image"}
    </LinkOf>
  );
}

function LinkOf({
  target,
  surface,
  children,
}: {
  target: LinkTarget;
  surface: ProseSurface;
  children?: ReactNode;
}) {
  if (target.kind === "external")
    return (
      <a href={target.href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  if (target.kind === "text") return <TextLink target={target}>{children}</TextLink>;
  if (surface.kind === "notice") return <NoticeLink href={target.href}>{children}</NoticeLink>;
  if (target.kind === "chat") return <ChatLink target={target}>{children}</ChatLink>;
  if (target.kind === "page") return <PageLink target={target}>{children}</PageLink>;
  return <RouteLink href={target.href}>{children}</RouteLink>;
}

/** A plain left click is the app's to route; any modified click keeps the browser's meaning. */
const plainClick = (event: React.MouseEvent) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/** A notice card is not the app: its internal links open the full window, as its Open does. */
function NoticeLink({ href, children }: { href: string; children?: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(event) => {
        if (plainClick(event) && openFullWindow(href)) event.preventDefault();
      }}
    >
      {children}
    </a>
  );
}

/** A Pea chat opens through the same navigator as the subagent dots. */
function ChatLink({
  target,
  children,
}: {
  target: Extract<LinkTarget, { kind: "chat" }>;
  children?: ReactNode;
}) {
  const { open } = useSessionAddress();
  return (
    <a
      href={target.href}
      onClick={(event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        open(target.session);
      }}
    >
      {children}
    </a>
  );
}

function PageLink({
  target,
  children,
}: {
  target: Extract<LinkTarget, { kind: "page" }>;
  children?: ReactNode;
}) {
  const shell = useShellNavigation();
  return (
    <a
      href={target.href}
      onClick={(event) => {
        if (!shell || !plainClick(event)) return;
        event.preventDefault();
        void shell.open("page", target.page, {});
      }}
    >
      {children}
    </a>
  );
}

function RouteLink({ href, children }: { href: string; children?: ReactNode }) {
  const go = useDestination();
  return (
    <a
      href={href}
      onClick={(event) => {
        if (plainClick(event) && go(href)) event.preventDefault();
      }}
    >
      {children}
    </a>
  );
}

/** Not a destination this app can open: the label stays prose, the target is text, copyable
 * unless it hides characters. */
function TextLink({
  target,
  children,
}: {
  target: Extract<LinkTarget, { kind: "text" }>;
  children?: ReactNode;
}) {
  const { copied, copy } = useCopy();
  const { text } = target;
  if (!text) return <>{children}</>;
  const label = flatText(children) !== text && <>{children} </>;
  if (!target.copy)
    return (
      <>
        {label}
        <code>{text}</code>
      </>
    );
  return (
    <>
      {label}
      <code
        role="button"
        tabIndex={0}
        title={copied ? "Copied" : "Copy"}
        className="cursor-copy"
        onClick={() => copy(text)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          copy(text);
        }}
      >
        {text}
      </code>
    </>
  );
}

const flatText = (node: ReactNode): string =>
  typeof node === "string" ? node : Array.isArray(node) ? node.map(flatText).join("") : "";
