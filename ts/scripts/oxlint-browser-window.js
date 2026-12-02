// Browser services exposed directly to the web UI. The address adapter owns the Window itself.
const members = new Set([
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

export default {
  meta: { name: "browser-address" },
  rules: {
    "window-member": {
      meta: {
        type: "problem",
        messages: { address: "Use an approved window member or the browser address adapter." },
      },
      create(context) {
        return {
          Identifier(node) {
            if (node.name !== "window") return;
            const parent = node.parent;
            if (parent?.type === "MemberExpression" && !parent.computed) {
              if (parent.property === node) return;
              if (parent.object === node && members.has(parent.property.name)) return;
            }
            if (parent?.key === node && !parent.computed && !parent.shorthand) return;
            context.report({ node, messageId: "address" });
          },
        };
      },
    },
  },
};
