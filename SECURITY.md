# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities through GitHub's **private vulnerability reporting** for this repository: open the **Security** tab → **Advisories** → **Report a vulnerability**.

Do **not** open a public issue, discussion, or pull request for a vulnerability that could expose member media, bypass Cloudflare Access/group authorization, leak credentials, or otherwise affect operators before a fix is available.

Please include:

- the affected commit or deployment version/commit SHA if known;
- the route, feature, or configuration involved;
- reproduction steps or a proof of concept;
- the impact and whether authentication/admin access is required;
- any mitigation you have already applied.

This is a small open-source project, not a staffed security team. Maintainers will make a best-effort response, coordinate a fix, and credit reporters unless they prefer otherwise. Do not access, modify, or copy other people's media or data while researching.

## Supported versions

Until the first stable tag exists, security fixes land on `main` and operators should redeploy from a current commit. After release tagging begins, only the latest tagged release line is expected to receive security fixes; older self-hosted deployments should upgrade.

## Scope

In scope for upstream fixes:

- authentication or Cloudflare Access JWT validation bypasses;
- per-group authorization or member isolation failures;
- accidental exposure of R2 object keys, media bytes, member emails, or admin functionality;
- upload/finalize/delete/archive validation flaws;
- insecure defaults in the deployment template or documentation;
- dependency vulnerabilities with a practical exploit path in this app.

Operator responsibility (not an upstream vulnerability by itself):

- keeping the deployment current and redeploying fixes;
- protecting Cloudflare account credentials and API tokens;
- rotating `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `CLOUDFLARE_API_TOKEN` if exposed;
- keeping Cloudflare Access policies aligned with intended membership;
- never enabling `DEV_STUB_ACCESS` in production;
- choosing appropriate Access login methods and session durations;
- if optional MCP access is enabled, restricting Managed OAuth client registration/redirect URIs, treating connected agents as acting with the member's identity, and disabling `MCP_ENABLED` when agent access is not needed;
- backing up D1/R2 data and controlling who is marked `is_admin`.

## Secret and identifier hygiene

Secrets must only be configured through `wrangler secret put` or local gitignored env files. The committed `wrangler.template.jsonc` must not contain real secrets. Operational identifiers such as account/database/Access ids are not secrets, but they are deployment-specific and should stay in the operator's local working copy or private fork rather than being committed upstream.
