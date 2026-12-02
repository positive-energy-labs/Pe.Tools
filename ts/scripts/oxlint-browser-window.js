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

export default {
  meta: { name: "browser-address" },
  rules: {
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
