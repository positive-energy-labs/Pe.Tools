module.exports = {
  hooks: {
    readPackage(pkg) {
      // Packages that publish React typings import "react" from their .d.ts files, yet many do not
      // declare @types/react. The shared store has no hoisting to hide that: their types fall to
      // `any`. Declare what they use, as the packages that get this right already do.
      if (
        pkg.peerDependencies?.react &&
        !pkg.peerDependencies["@types/react"] &&
        !pkg.dependencies?.["@types/react"]
      ) {
        pkg.peerDependencies["@types/react"] = "*";
        pkg.peerDependenciesMeta = {
          ...pkg.peerDependenciesMeta,
          "@types/react": { optional: true },
        };
      }
      if (pkg.name !== "@ai-sdk/ui-utils" || pkg.version !== "1.2.11") return pkg;
      const { zod: _zod, ...peerDependencies } = pkg.peerDependencies;
      return {
        ...pkg,
        dependencies: { ...pkg.dependencies, zod: "3.25.76" },
        peerDependencies,
      };
    },
  },
};
