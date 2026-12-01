/** jsdom ships no types; these tests read only a window it builds. */
declare module "jsdom" {
  export class JSDOM {
    constructor(html: string, options: { url: string; runScripts: "outside-only" });
    readonly window: Window & typeof globalThis;
  }
}
