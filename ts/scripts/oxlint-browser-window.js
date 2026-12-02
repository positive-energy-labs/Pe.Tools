// Browser services exposed directly to the web UI. The address adapter owns the Window itself.
const windowMembers = new Set([
  "__PE_INSPECT__",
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
  "title",
  "visibilityState",
]);
const traversalMembers = {
  history: new Set(["go", "back", "forward"]),
  navigation: new Set(["back", "forward", "traverseTo"]),
};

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
        messages: { traversal: "Browser history traversal belongs to the person." },
      },
      create(context) {
        return {
          MemberExpression(node) {
            const receiver = receiverName(node.object);
            if (
              (receiver === "history" || receiver === "navigation") &&
              traversalMembers[receiver].has(memberName(node))
            )
              context.report({ node, messageId: "traversal" });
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
