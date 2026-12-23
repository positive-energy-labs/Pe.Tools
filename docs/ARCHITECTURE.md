# How Pe.Tools fits together

One page. It names the parts, who owns what, and the choices that are easy to get wrong. ADRs hold the reasons, and feature ledgers hold the rest.

```text
 engineer            Pea                 Pods              the web app            One Find in Revit
     \________________|___________________|___________________|______________________/
                                          |
              one server: T3, with Pe loaded into it as a plugin (ts/apps/host)
              |                           |                              |
     T3 owns chat, models,       Pe owns Work, history,        products: ducts, families, rooms
     pairing and sharing         Pages and the operations      (ts/products/<name>)
                                          |
              SQLite (pe.db for facts, cache.db for anything rebuildable) + files by content hash
                                          |
              the Revit SDK's local HTTP door (pe-revit)
                                          |
              Pe.App, a thin add-in  ->  Pe.Revit.* libraries  ->  the Revit document
```

## Who owns what

- **T3 is the server; Pe is a plugin in it.** Do not rebuild chat, threads, providers, pairing or sharing. [ADR 0067](adr/0067-sqlite-substrate-and-t3-plugin-host.md)
- **C# operation definitions are the public contract for Revit.** Their shapes and `[Op]` declarations live in `dotnet/Pe.Shared.HostContracts/Operations`, `dotnet/Pe.Revit.Global/Services/Host` and `dotnet/Pe.App/Host`. The TypeScript catalog is generated from them and never edited.
- **Libraries own meaning.** `Pe.Revit.*` reads and writes documents. `Pe.Shared.*` holds the portable C# contracts and rules, with no Revit. Duct and fan calculations are TypeScript, in `ts/products/ducts/domain`. Everything above adapts these.
- **`@pe/host-core` is portable too:** no Node, no operating system paths. Desktop-only code enters through `HostContributions` in `ts/apps/host`. [ADR 0072](adr/0072-portable-effect-host-core.md), as amended
- **A product has up to four parts:** `contract` (its hand-written shapes), `domain` (pure rules), `host` and `web`. Host and web may use domain and contract, never the reverse, and products meet only through contracts. Fans and duct systems live inside ducts.
- **The SDK decides which Revit you may touch.** A checkout never drives an installed Revit, or the reverse. Do not add a second check here.

## Choices that are easy to get wrong

- **Name the Revit session on every call.** Only the page inside Revit may assume its own. A server's address does not tell you which Revit it means.
- **Intent and observation are separate histories.** Work is what someone wants; model state is what Revit reported. Never write one as the other. A command whose result is unknown stays open until Revit settles it.
- **Settings and Pods are files, edited through Work,** so people and Pea get the same undo. [ADR 0071](adr/0071-stateless-reads-real-scope-work-and-active-work-route.md)
- **No database inside Revit.**
- **Reads start shallow.** List first; a deeper read names its target and a limit. Models are large.
- **Script a change before making it an operation.** Promote it once it is stable and repeated.
- **Prefer a `Document` to a `UIApplication`.** Code that needs only the document also works headless and in tests.
- **Revit 2025 and 2026 show our pages inside Revit;** 2023 and 2024 open the browser instead.
- **The SDK builds and signs the installer; the installed host updates itself** (`ts/apps/host/src/update-route.ts`). Signing is in `build/`, and the installed layout is `product.payloads.json`.
