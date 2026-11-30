# Agent glossary

Terms for document selection and capability discovery. The contracts live in `packages/agent-contracts/src/target.ts` and `capability.ts`.

## Targeting

**Turn**:
One admitted message and its run. The viewer note records what the person was looking at when they pressed Send.

**Document key**:
The explicit `documentKey` on a document call. When more than one connected Revit holds that key, the caller supplies `session` to resolve the ambiguity.

**Eligible**:
A session whose Revit year equals the document's saved year. A file opens only in its own year;
an upgrade is an explicit human verb, never a resolution.
_Avoid_: Compatible, matching.

**File year**:
The Revit year that saved a `.rvt` or `.rfa`, read from the file header by the SDK with no Revit
running. Null when unreadable; then every session is eligible and `doc open` is the backstop.
_Avoid_: Format, document version.

**Resolved target**:
The session and document a call actually ran against, as the host reports them in the
`x-pe-resolved-session` and `x-pe-resolved-document` headers. Every `pe_do` and `pe_read` result
carries one, so a tool card shows what was touched, not what was typed. `resolvedTargetSchema`.
_Avoid_: Target, before/after stamp.

**Fleet**:
The set of connected Revit sessions and the document each has active, as the host reports it.
Each session carries its Revit year.
_Avoid_: World, topology, bridge sessions.

**Custody**:
A fact about a session: `controlled` when the SDK launched it and holds its receipt, `observed`
when it is the user's own Revit. Custody is read from the fleet; it is never a selector.
_Avoid_: Lane, mode.

## Capability

**Capability**:
One thing Pea can do, as one entry in the one catalog: an op, a route document, a route command, a
pod button, or a skill. Every entry carries `needs`, `mutates`, `actor`, and an input schema.
`capabilitySchema` in `capability.ts`.
_Avoid_: Tool, door, operation (when the entry is not an `op:` row), tier.

**Catalog**:
The list of every Capability, assembled at request time from the sources that own them and served
by `GET /pe/capabilities`. A source that cannot answer is named in `sources`; nothing is hidden.
_Avoid_: Manifest, map (the map is the compressed view of the catalog).

**Door**:
A Pea tool that reaches the catalog: `pe_find` ranks it, `pe_read` runs an entry with
`mutates: false`, and `pe_do` runs queries and commands. Document calls carry an explicit key.
_Avoid_: Verb, endpoint.

**Actor**:
Who may run a Capability. `any` includes Pea; `human` refuses Pea with a hint to ask the user.
Lifecycle verbs `restart`, `stop`, and `close` are `human`.
_Avoid_: Permission, role.
