# Who signs Pe.Tools releases

Open. The owner picks; delete this file when the choice becomes an ADR. Prices were read on 2027-01-02 and change.

An installed copy takes an update only when two signatures hold. The release list must be signed by the publisher named in the policy inside the installed copy. The installer must carry a Windows signature that Windows trusts and that names the same publisher. No signing identity exists today, so no build ships a policy and no build updates itself.

| | Cost | Work | What a coworker sees | What it does not protect |
|---|---|---|---|---|
| **A. Bought company certificate, key held in the seller's cloud** | About €209 to $715 a year ([comparison](https://costgoat.com/compare/code-signing)) | Company identity check, then a signing login at each release. No code change expected | The firm's name on the installer. SmartScreen may still warn until the file is known. Revit can remember the publisher | Someone who can use the signing login. A bad release we sign ourselves |
| **B. Azure Artifact Signing** | About $120 a year (same comparison; Microsoft's page showed no figure) | Identity check of [1 to 30 business days](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart), plus PeSdk work | Same as A | Someone who can use the Azure account |
| **C. Certificate the firm makes itself** | Free | IT must push it to every computer as a trusted root, or each install needs an administrator | The firm's name on managed computers. Unknown publisher, and refused updates, everywhere else | If the key leaks, its holder can sign anything those computers trust, not only Pe.Tools |
| **D. Key pinned inside the installer** | Free | PeSdk change: accept an installer because the signed list names its hash, with no Windows signature | Unknown publisher on the first install, and Revit's unsigned add-in prompts stay | The first install. A lost key means a reinstall by hand on every computer |

**Recommendation: A.** It fits the checks as they are, covers the first install and the Revit prompts, and needs nothing from IT. Before paying, confirm with the seller that the certificate appears in the Windows certificate store and can sign a plain file as well as an installer, because `publish-release` signs the release list with it.

B is cheaper but does not fit yet. Its certificates [last 72 hours and Microsoft says to pin the profile's identifier, not a thumbprint](https://learn.microsoft.com/en-us/azure/artifact-signing/concept-certificate-management), while our policy pins issuer thumbprints. Whether it can sign the release list at all is unconfirmed. D drops the Windows signature check that PeSdk ADR 0004 requires, so it weakens what exists.

After the choice: commit `release-publisher-policy.json` at the repo root (`expectedSubject`, `allowedRootThumbprints`, `allowedIssuerThumbprints`, `requireTimestamp: true`). The next build ships it. Every copy installed before that build must be upgraded once by hand.
