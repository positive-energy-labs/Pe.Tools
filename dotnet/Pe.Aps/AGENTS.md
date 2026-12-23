# Pe.Aps

## Scope

Owns APS authentication mechanics for Pe.Tools: OAuth login/refresh, persisted DPAPI token storage, and cross-process token locking. Keep local operator UX, repo paths, and Revit artifact DTOs out of this package.

## Purpose

`Pe.Aps` is the reusable APS auth adapter boundary. It sends the OAuth v2 requests itself, without an Autodesk SDK, and hides them and token persistence behind small services used by `Pe.Host.Tray` without duplicating OAuth or token-store logic.

## Critical Entry Points

- `Aps.cs` - top-level APS auth facade (`GetToken`, `GetTokenResult`, `GetPersistedTokenStatus`, `ClearPersistedTokens`).
- `Auth/IApsCredentialProvider.cs` - credential contract this package consumes; the concrete loader is `dotnet/Pe.Shared.StorageRuntime/ApsCredentialSource.cs`, which reads APS web credentials from global settings.
- `Auth/ApsAuthService.cs` - CLI/host-friendly login/logout/token façade.
- `Auth/PersistedApsTokenStore.cs` - DPAPI-protected, mutex-guarded token store.
- `Core/ApsAuthenticationService.cs` - OAuth v2 requests over `HttpClient`, the browser callback, and token acquisition/refresh.

## Living Memory

- Targets `net48` only, like `Pe.Host.Tray`, its one consumer. The installer ships no .NET runtime for either.
- `tokens.json` belongs to signed-in users. Its key, JSON shape and DPAPI `CurrentUser` protection without entropy must stay readable.
- Error messages may name the grant type and HTTP status, never a response body, code, token or secret.
- Design Automation, Data Management, and Object Storage clients were retired in `w0-da-delete` (preserved in git history if DA is ever revived).
- `Pe.Aps` must not know manifest formats, receipt formats, repo roots, CLI logging conventions, or local dev-session behavior.
