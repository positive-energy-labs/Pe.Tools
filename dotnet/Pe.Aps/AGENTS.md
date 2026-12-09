# Pe.Aps

## Scope

Owns APS authentication mechanics for Pe.Tools: OAuth login/refresh, persisted DPAPI token storage, and cross-process token locking. Keep local operator UX, repo paths, and Revit artifact DTOs out of this package.

## Purpose

`Pe.Aps` is the reusable APS auth adapter boundary. It hides Autodesk Authentication SDK quirks and token persistence behind small services used by `Pe.Host.Tray` without duplicating OAuth or token-store logic.

## Critical Entry Points

- `Aps.cs` - top-level APS auth facade (`GetToken`, `GetTokenResult`, `GetPersistedTokenStatus`, `ClearPersistedTokens`).
- `Auth/IApsCredentialProvider.cs` - credential contract this package consumes; the concrete loader is `dotnet/Pe.Shared.StorageRuntime/ApsCredentialSource.cs`, which reads APS web credentials from global settings.
- `Auth/ApsAuthService.cs` - CLI/host-friendly login/logout/token façade.
- `Auth/PersistedApsTokenStore.cs` - DPAPI-protected, mutex-guarded token store.
- `Core/ApsAuthenticationService.cs` - OAuth, persisted token store, and token acquisition/refresh.

## Living Memory

- Design Automation, Data Management, and Object Storage clients were retired in `w0-da-delete` (preserved in git history if DA is ever revived).
- `Pe.Aps` must not know manifest formats, receipt formats, repo roots, CLI logging conventions, or local dev-session behavior.
