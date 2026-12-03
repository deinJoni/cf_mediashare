# Release & repository governance

This project is a source-only, self-hosted template. Releases are git tags plus GitHub Release notes; no npm package or hosted service is published.

## Branching and merge policy

`main` is the only long-lived branch and must stay deployable.

Current repository policy:

- all changes land through a pull request, including maintainer changes;
- the `verify` CI check (typecheck + lint + build) must pass and the branch must be up to date;
- linear history is required;
- force-pushes and branch deletion are disabled on `main`;
- conversations must be resolved before merge;
- protections apply to administrators too;
- head branches are deleted automatically after merge.

Approvals are not mandatory in the current solo-maintainer phase, but the PR/CI/linear-history gates still apply. If regular contributors join, raise the required approval count deliberately rather than bypassing protection.

Feature branches should be short-lived and scoped to one issue/phase. Rebase or merge-forward as needed before merge; do not keep stale merged branches around.

## Versioning policy

Tags use lightweight semantic versioning with a `v` prefix:

- `vMAJOR.MINOR.PATCH` for releases (for example `v1.0.0`);
- `vMAJOR.MINOR.PATCH-rc.N` for optional release candidates;
- patch releases for backwards-compatible fixes;
- minor releases for backwards-compatible feature additions;
- major releases for breaking deployment, migration, API, or operator-workflow changes.

A release is not just a tag: the GitHub Release notes should call out migrations, new required secrets/vars, operational changes, and any manual steps deployers must perform.

## Gate for `v1.0.0`

`v1.0.0` was the first stable tag. These were the gates it had to close, and the same bar applies when judging whether a future major version is release-ready:

1. correctness/security hardening issues are fixed or explicitly deferred with documented rationale;
2. a fresh clone can follow `DEPLOY.md` to provision and deploy without inheriting another deployment's identifiers;
3. v1 upload-size scope is explicit (decision: single-PUT files up to 5 GiB; the multipart feature itself is post-v1 — see `DEVELOPMENT.md`);
4. `pnpm typecheck`, `pnpm lint`, and `pnpm build` are green on `main`;
5. the deployment smoke path is documented/verified (`/api/health` plus the relevant manual upload/serve path);
6. README, PRD, DEVELOPMENT, DEPLOY, and operator/security docs agree about architecture and status.

Optional Phase 7 features are not v1 blockers.

## Cutting a release

Releases are cut from `main` after CI is green. First land a release-prep PR that sets the root `package.json` `version` field to the release number — the deployment stamp (`/api/health`, smoke checks) reads it, so the tagged commit should already carry it:

```bash
git checkout main
git pull --ff-only
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
gh release create vX.Y.Z --generate-notes
```

Before tagging, verify the migration story. If a release includes D1 migrations or required configuration changes, the release notes must state the safe order (for example: backup → migrate → deploy → smoke check) and any rollback caveats.

## Hotfixes

For a hotfix, branch from the affected tagged commit or current `main` as appropriate, open a normal PR, let `verify` pass, merge, then tag the patch release from `main`. Do not force-push or rewrite release tags; if a tag is badly broken, cut the next patch version and explain it in the release notes.

## Repository hygiene

- Private vulnerability reporting is enabled; see `SECURITY.md`.
- Delete-branch-on-merge is enabled; stale merged branches should be removed rather than kept as references.
- Operational identifiers and secrets must not be committed to the public template. `wrangler.template.jsonc` upstream remains depersonalized (CI-enforced); each operator's `wrangler.jsonc` is a generated, gitignored local overlay.
- GitHub Projects/wiki/features should only be enabled if they are actually used; otherwise keep the public repository surface small.
