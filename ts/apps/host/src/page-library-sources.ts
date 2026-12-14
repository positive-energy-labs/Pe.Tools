/**
 * One source map for host serving and payload staging, relative to this module. A leaf with no host
 * imports, so payload staging can read it without resolving a host lane (row 5 build).
 */
export const PAGE_LIBRARY_SOURCES = {
  "pe.js": "./pages/pe.js",
  "pe.css": "./pages/pe.css",
  "revit.js": "../../../packages/ui/src/revit/revit.js",
  "revit.css": "../../../packages/ui/src/revit/revit.css",
  "ui/pe-ui.js": "../../../packages/ui/dist/pe-ui.js",
  "ui/pe-ui.css": "../../../packages/ui/dist/pe-ui.css",
} as const;
