/**
 * How prose draws what `linkTarget` decided: one renderer per kind, and only `text` and `jump`
 * draw no address of their own. The raw href or src never reaches the DOM: each anchor's `href` is
 * the classifier's one address, and a plain click opens that same string. No Markdown image loads.
 */
import { cloneElement, createContext, isValidElement, useContext, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useCopy } from "@pe/kit/lib/use-copy";
import { browserAddress, captureVisit, commitHref, historyOf } from "#/route/address-transport";
import { TooltipHint } from "@pe/kit/lang/tooltip";
import { openFullWindow } from "#/navigation/surface-host";
import { linkTarget, withoutHidden, type LinkScope, type LinkTarget } from "./link-target";

/**
 * Where the prose is drawn, provided by the surface that draws `Markdown`. A chat knows its engine
 * environment (null when unknown); a reply notice is a card outside the app, so every in-app link
 * hands off to the full window. Prose drawn under neither is a programming error.
 */
export type ProseSurface = { kind: "chat"; environment: string | null } | { kind: "notice" };

export const ProseSurfaceOf = createContext<ProseSurface | null>(null);
/** Inside a link, an image is only its alt text: anchors never nest. */
const InsideLink = createContext(false);

type AnchorProps = React.ComponentProps<"a"> &
  ExtraProps & { "data-footnote-ref"?: unknown; "data-footnote-backref"?: unknown };

export function ProseLink(props: AnchorProps) {
  return <Classified href={props.href} label={props.children} anchor={props} />;
}

/** A Markdown image is never fetched: it is its link (or text), labelled by its alt text. */
export function ProseImage({ src, alt }: React.ComponentProps<"img"> & ExtraProps) {
  const label = withoutHidden(alt ?? "") || "image";
  if (useContext(InsideLink)) return <>{label}</>;
  return <Classified href={typeof src === "string" ? src : undefined} label={label} />;
}

function Classified(props: { href: string | undefined; label: ReactNode; anchor?: AnchorProps }) {
  const surface = useContext(ProseSurfaceOf);
  if (!surface) throw Error("Prose links need a ProseSurfaceOf provider (chat or notice)");
  return surface.kind === "chat" ? (
    <ChatLinkOf {...props} environment={surface.environment} />
  ) : (
    <LinkOf
      {...props}
      scope={{ frontend: browserAddress().href, environment: null, inPlace: false }}
      open={openFullWindow}
    />
  );
}

/** In a chat, the in-place address is recomputed as the window moves, and a click commits it. */
function ChatLinkOf(props: {
  href: string | undefined;
  label: ReactNode;
  anchor?: AnchorProps;
  environment: string | null;
}) {
  const router = useRouter();
  useRouterState({ select: (state) => state.location.href });
  const history = historyOf(router);
  const { pathname, search } = history.location;
  const frontend = new URL(`${pathname}${search}`, browserAddress().origin).href;
  return (
    <LinkOf
      {...props}
      scope={{ frontend, environment: props.environment, inPlace: true }}
      open={(href) => {
        void commitHref(captureVisit(history), router, href);
        return true;
      }}
    />
  );
}

function LinkOf({
  href,
  label,
  anchor,
  scope,
  open,
}: {
  href: string | undefined;
  label: ReactNode;
  anchor?: AnchorProps;
  scope: LinkScope;
  open: (href: string) => boolean;
}) {
  // The back-link's marker is an empty attribute: presence, not truth, marks it.
  const footnote =
    anchor?.["data-footnote-ref"] !== undefined || anchor?.["data-footnote-backref"] !== undefined;
  const target = linkTarget(href, scope, footnote);
  const children = <InsideLink.Provider value>{withoutHiddenIn(label)}</InsideLink.Provider>;
  if (target.kind === "jump") return <Jump id={target.id} anchor={anchor ?? {}} label={children} />;
  if (target.kind === "text") return <TextLink target={target}>{children}</TextLink>;
  if (target.kind === "external") {
    // The words never vouch for the address: the host it reaches always follows them, each side
    // isolated so neither can reorder across the other.
    const words = (
      <>
        <bdi>{children}</bdi>{" "}
        <bdi dir="ltr" data-link-host="" className="inline-block t-small text-ink-mute">
          {target.host}
        </bdi>
      </>
    );
    return target.href.startsWith("mailto:") ? (
      <a href={target.href}>{words}</a>
    ) : (
      <a href={target.href} target="_blank" rel="noopener noreferrer">
        {words}
      </a>
    );
  }
  return (
    <a
      href={target.href}
      onClick={(event) => {
        if (plainClick(event) && open(target.href)) event.preventDefault();
      }}
    >
      {children}
    </a>
  );
}

/** A plain left click is the app's to route; any modified click keeps the browser's meaning. */
const plainClick = (event: React.MouseEvent) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

/** A footnote marker or back-link the renderer generated: it scrolls within its own message. */
function Jump({ id, anchor, label }: { id: string; anchor: AnchorProps; label: ReactNode }) {
  return (
    <a
      href={`#${id}`}
      id={anchor.id}
      className={anchor.className}
      aria-label={anchor["aria-label"]}
      aria-describedby={anchor["aria-describedby"]}
      onClick={(event) => {
        event.preventDefault();
        const message = event.currentTarget.closest(".prose");
        message?.querySelector(`#${CSS.escape(id)}`)?.scrollIntoView({ block: "nearest" });
      }}
    >
      {label}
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
  children: ReactNode;
}) {
  const { copied, copy } = useCopy();
  const { text } = target;
  if (!text) return children;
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
      <TooltipHint content={copied ? "Copied" : "Copy"}>
        <code
          role="button"
          tabIndex={0}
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
      </TooltipHint>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}

/** A link's words without hidden characters, however deep they sit in its inline markup. */
const withoutHiddenIn = (node: ReactNode): ReactNode =>
  typeof node === "string"
    ? withoutHidden(node)
    : Array.isArray(node)
      ? node.map(withoutHiddenIn)
      : isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined
        ? cloneElement(node, { children: withoutHiddenIn(node.props.children) })
        : node;

const flatText = (node: ReactNode): string =>
  typeof node === "string"
    ? node
    : Array.isArray(node)
      ? node.map(flatText).join("")
      : node && typeof node === "object" && "props" in node
        ? flatText((node.props as { children?: ReactNode }).children)
        : "";
