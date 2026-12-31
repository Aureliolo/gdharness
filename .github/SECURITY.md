# Security

## Reporting

Report a vulnerability privately through
[GitHub's advisory form](https://github.com/Aureliolo/gdharness/security/advisories/new).
Do not open a public issue for anything exploitable.

Include what you did, what happened and what you expected. A minimal reproduction is worth
more than a description.

## What is in scope

gdharness runs on a developer's machine and drives a Godot editor and a running game. The
things worth reporting:

- The runtime bridge or the editor bridge reachable from outside the machine, or from a
  release build rather than a debug one.
- A web page, or a program without the key, getting a call through either bridge, or getting the
  editor addon to run one.
- A tool doing something the caller did not ask for. Path traversal out of the project directory,
  argument injection into the Godot command line and a file written outside the project all count.
- Anything that makes the release archive differ from what was built and attested.
- Secrets or tokens read, logged or transmitted by the server.

## What is not

- A program running as you that reads the key and connects. The bridges bind loopback and refuse to
  serve a release build, and what runs as you is inside the trust boundary by design.
- An MCP client sending hostile arguments. The client is the operator here.

## Releases

Every release is built in CI on Linux by `release-build.yml`, from a signed commit on `main` with a
frozen lockfile. Each one ships the archive, a SHA-256 sidecar and an SPDX SBOM. It carries two
Sigstore attestations, for build provenance and for the SBOM bound to the archive. Running the build
and the signing in that one reusable workflow meets SLSA Build Level 3.

The attestations are attached to the release as `gdharness-<version>.intoto.jsonl` and stored on
the repository. They verify from the file alone. Releases are immutable and the `v*` tags cannot
be moved.

```bash
signer=Aureliolo/gdharness/.github/workflows/release-build.yml
gh attestation verify gdharness-<version>.tgz --repo Aureliolo/gdharness --signer-workflow "$signer"
gh attestation verify gdharness-<version>.tgz --repo Aureliolo/gdharness --signer-workflow "$signer" --predicate-type https://spdx.dev/Document
gh attestation verify gdharness-<version>.tgz --repo Aureliolo/gdharness --signer-workflow "$signer" --bundle gdharness-<version>.intoto.jsonl
sha256sum --check gdharness-<version>.tgz.sha256
```

## OpenSSF Scorecard

OpenSSF Scorecard checks the repository on every push to `main` and publishes
[the score](https://scorecard.dev/viewer/?uri=github.com/Aureliolo/gdharness).

Changes reach `main` through a pull request with every required check passing. Force pushes and
deletion are refused, for administrators too.
