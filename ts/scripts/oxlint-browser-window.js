// Browser services exposed directly to the web UI. The address adapter owns the Window itself.
const windowMembers = new Set([
  "addEventListener",
  "chrome",
  "clearTimeout",
  "devicePixelRatio",
  "dispatchEvent",
  "focus",
  "innerHeight",
  "launchQueue",
  "localStorage",
  "matchMedia",
  "pe",
  "removeEventListener",
  "sessionStorage",
  "setTimeout",
]);
const documentMembers = new Set([
  "URL",
  "activeElement",
  "addEventListener",
  "body",
  "createElement",
  "dispatchEvent",
  "documentElement",
  "execCommand",
  "getElementById",
  "hasFocus",
  "head",
  "querySelector",
  "querySelectorAll",
  "removeEventListener",
  "startViewTransition",
  "title",
  "visibilityState",
]);
const traversalMembers = {
  history: new Set(["go", "back", "forward"]),
  navigation: new Set(["back", "forward", "traverseTo"]),
};
const browserReceivers = new Set([
  "win",
  "window",
  "globalThis",
  "self",
  "parent",
  "top",
  "opener",
  "document",
]);
const historyReads = new Set(["state", "length"]);
const adapterWindowMembers = new Set([
  "addEventListener",
  "history",
  "location",
  "navigation",
  "open",
  "removeEventListener",
]);

function usesAdapterWindowDirectly(node) {
  const use = node.parent;
  if (use?.type === "MemberExpression" && !use.computed)
    return use.property === node || adapterWindowMembers.has(use.property.name);
  if (use?.type === "AssignmentPattern" && use.left.name === "win") return true;
  if (use?.type === "UnaryExpression" && use.operator === "typeof") return true;
  const callee = use?.callee;
  return (
    use?.type === "CallExpression" &&
    use.arguments[0] === node &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.name === "browserOwners" &&
    ["get", "set", "delete"].includes(callee.property.name)
  );
}

function directBrowserAccess(node, name) {
  const access = node.parent;
  if (
    node.computed ||
    access?.type !== "MemberExpression" ||
    access.object !== node ||
    access.computed
  )
    return false;
  const member = access.property.name;
  if (name === "navigation") return member === "currentEntry";
  const use = access.parent;
  if (historyReads.has(member))
    return (
      !(use?.type === "AssignmentExpression" && use.left === access) &&
      use?.type !== "UpdateExpression" &&
      !(use?.type === "UnaryExpression" && use.operator === "delete")
    );
  return (
    (member === "pushState" || member === "replaceState") &&
    use?.type === "CallExpression" &&
    use.callee === access
  );
}

const memberName = (node) => (node.computed ? node.property.value : node.property.name);

const receiverName = (node) =>
  node.type === "Identifier"
    ? node.name
    : node.type === "MemberExpression"
      ? memberName(node)
      : undefined;

export default {
  meta: { name: "browser-address" },
  rules: {
    "no-traversal": {
      meta: {
        type: "problem",
        messages: {
          traversal: "Browser history traversal belongs to the person.",
          native:
            "Use direct native history reads or a direct pushState/replaceState call in the adapter.",
        },
      },
      create(context) {
        const adapter = context.filename
          .replaceAll("\\", "/")
          .endsWith("/web-kernel/src/shell/browser-address.ts");
        return {
          Identifier(node) {
            if (
              adapter &&
              (node.name === "win" || node.name === "window") &&
              !usesAdapterWindowDirectly(node)
            )
              context.report({ node, messageId: "native" });
          },
          MemberExpression(node) {
            const receiver = receiverName(node.object);
            const member = memberName(node);
            const browser = node.object.type === "Identifier" && browserReceivers.has(receiver);
            if (
              (member === "history" || member === "navigation") &&
              (adapter || browser) &&
              !(adapter && browser && directBrowserAccess(node, member))
            ) {
              context.report({ node, messageId: "native" });
              return;
            }
            if (browser && node.computed && (adapter || receiver === "win")) {
              context.report({ node, messageId: "native" });
              return;
            }
            if (
              (receiver === "history" || receiver === "navigation") &&
              traversalMembers[receiver].has(member)
            )
              context.report({ node, messageId: "traversal" });
          },
          ObjectPattern(node) {
            const source = node.parent?.init ?? node.parent?.right;
            if (source?.type !== "Identifier" || !browserReceivers.has(source.name)) return;
            if (
              node.properties.some(
                ({ key, computed }) =>
                  computed ||
                  key?.name === "history" ||
                  key?.value === "history" ||
                  key?.name === "navigation" ||
                  key?.value === "navigation",
              )
            )
              context.report({ node, messageId: "native" });
          },
        };
      },
    },
    "window-member": {
      meta: {
        type: "problem",
        messages: { address: "Use an approved {{name}} member or the browser address adapter." },
      },
      create(context) {
        return {
          Identifier(node) {
            const members =
              node.name === "window"
                ? windowMembers
                : node.name === "document"
                  ? documentMembers
                  : undefined;
            if (!members) return;
            const parent = node.parent;
            if (parent?.type === "MemberExpression" && !parent.computed) {
              if (parent.property === node) return;
              if (parent.object === node && members.has(parent.property.name)) return;
            }
            if (parent?.key === node && !parent.computed && !parent.shorthand) return;
            for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper)
              if (scope.set.get(node.name)?.defs.length) return;
            context.report({ node, messageId: "address", data: { name: node.name } });
          },
        };
      },
    },
  },
};
