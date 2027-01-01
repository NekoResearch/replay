# Replay documentation

## Start here

| Read | When |
| --- | --- |
| [Architecture](architecture.md) | You want to know how Replay works and which module does what. |
| [Technical reference](technical-reference.md) | You need an exact field, command, endpoint, environment variable, file path or limit. |

## Design documents

Each one states the problem, the limits, the fault model and the alternatives rejected.

| Document | Covers | Code |
| --- | --- | --- |
| [Charter loop](design/charter-loop.md) | How a run explores an app and proves what it finds. Read it before changing the engine. | `src/qa/` |
| [Check runner](design/check-runner.md) | Claims and saved regressions that run without a model. | `src/verifier/` |
| [Branch context](design/branch-verification.md) | How a white-box run reads the branch, the diff and the source. | `src/server/source.ts` |

## Elsewhere in the repository

- [README](../README.md): what Replay is and how to run it.
- [Development](../DEVELOPMENT.md): local setup and checks.
- [Evals](../evals/README.md): the benchmark corpus and how to run it.
- [Target skill](../skills/replay-target/SKILL.md): how an agent writes a target for a repository.

## Keeping these documents current

A change that alters behaviour, a limit, an endpoint or a stored file updates the matching document
in the same commit. Plans, measurements and research notes do not belong here.
