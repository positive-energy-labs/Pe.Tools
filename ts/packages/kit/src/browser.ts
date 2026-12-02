import * as kit from "./index";
import "./style.css";

// Attach only presentation; an offline Page never receives pretend host doors or credentials.
declare global {
  interface Window {
    pe?: { kit?: typeof kit; kitReady?: Promise<typeof kit> };
  }
}
const page = (window.pe ??= {});
page.kit = kit;
page.kitReady ??= Promise.resolve(kit);
