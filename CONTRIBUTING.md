# Contributing

SharedNet is an open framework, and its modules are meant to come from many people. There are four ways to add to it, from the
smallest to the largest:

| You have | What to do | Code? |
| --- | --- | --- |
| a set of options that worked, or did not | [share a recipe](#share-a-recipe) | no |
| a rule of your own, such as who hears whom | [write a script](#write-a-script) that SharedNet runs | a small file, in any language |
| a new way for a team to work | [write a module](#write-a-module) | TypeScript, inside SharedNet |
| a bug, or a sentence that is wrong | open an issue or a pull request | |

## Share a recipe

Fill in [the form](https://github.com/systemind-team/sharednet-client/issues/new?template=recipe.yml), or add a page to
[docs/recipes](docs/recipes/README.md#share-yours). What did not work is as welcome as what did.

## Write a script

A script is a small file that SharedNet runs during a goal, to decide one thing: who hears whom, or whether the work is good
enough. Five options take one, and [the table](docs/modules/README.md#write-your-own) says what each is given and what it answers. You need no change to SharedNet to use one. To give it to others:

1. Put it in `examples/`, such as [`examples/topologies/tree.py`](examples/topologies/tree.py). It should need nothing but its language's standard library.
2. Say in a comment at the top what it does and when a team needs it.
3. Link it from the page of its option.

## Write a module

Start with [an issue](https://github.com/systemind-team/sharednet-client/issues/new?template=module.yml) if you are not sure
where it belongs. Then:

**1. Set up.** You need Node 22.18 or newer and pnpm. Docker is needed only for real runs.

```sh
git clone https://github.com/systemind-team/sharednet-client && cd sharednet-client
pnpm install --frozen-lockfile --ignore-scripts
pnpm test
```

**2. Write the page first.** Copy [docs/modules/TEMPLATE.md](docs/modules/TEMPLATE.md) to `docs/modules/<module>/<name>.md`. If
you can say in one line what is different for the team, the rest follows from it.

**3. Write the code.**

| What | Where |
| --- | --- |
| What your option does, and what the agents are told | `packages/cli/src/modules/<name>.ts` |
| Its slot, its default and its line in the run's record | [`modules/index.ts`](packages/cli/src/modules/index.ts) |
| Its flag, and what it does not go with | `goalRunCommand` in [`cli.ts`](packages/cli/src/cli.ts) |
| Where the runner asks it | [`goal-run.ts`](packages/cli/src/goal-run.ts) |

[`topology.ts`](packages/cli/src/modules/topology.ts) is a good first one to read, and
[`recruit.ts`](packages/cli/src/modules/recruit.ts) shows one that acts while the team works.

**4. Test it.** Test a whole run against the fake Docker, as
[`goal-run-recruit.test.ts`](packages/cli/src/goal-run-recruit.test.ts) does. Then run it once with real agents: they find
what a test does not.

**5. Open a pull request.** Add your files to `scripts/export-manifest.json`, and run `node scripts/module-docs.mjs`, which puts
your page in the index.

### What we look for

- **Off means unchanged.** Without your flag, a run is what it was before. `goal-run-unchanged.test.ts` compares.
- **One decision.** A module answers one question. Two ideas are two modules, and a recipe puts them together.
- **It says no clearly.** A combination that cannot work is refused before an agent starts, in one sentence.
- **It leaves a record.** Somebody who reads the run later can see that it was on, and what it did.
- **The agents are told.** A rule that an agent does not know of looks like a fault to it.
- **Say what you saw.** Name the task, the model and the number of runs. A module does not have to raise a score to be useful.

## Rules for every change

Use a branch and a pull request. Say in the commit why, and name the agent that helped as a co-author. CI must pass before a merge.
What you contribute is under the [MIT license](LICENSE), like the rest.

Run the commands in [docs/TESTING.md](docs/TESTING.md). Every pure client test
runs here, including guest and login cases. Real-service tests remain with
the service and must verify the exact candidate artifact for API, identity,
membership, cursor or credential changes. Maintainers attach that evidence
without giving public/fork CI access to private code or production secrets.

`scripts/export-manifest.json` lists imported files with source hashes and
separately lists files maintained by this repository. Add intentional new
paths explicitly. Do not edit source hashes when changing a client file:
they describe the initial import, not the latest working tree.

Keep CLI runtime dependencies at zero unless a reviewed change explains the
need. The development-only `es-module-lexer` reads JS/TS import boundaries;
it replaces hand-written import matching and is not shipped in the CLI.

The public API contract is versioned behavior, not whatever a live deployment
happens to return. Report disagreement as a compatibility issue. New routes
require linked service work and real route tests before a client relies on them.

Until the coordinated cutover in [the roadmap](docs/roadmap.md), service-side
client changes must be reconciled into this candidate. After cutover, this
repository becomes authoritative for CLI/MCP/Skills; changes flow through
public PRs and the service pins reviewed artifacts. No bidirectional mirror.

## Releases

A source merge is not an npm release. Version bumps, compatibility notes and
artifact evidence belong in a release PR. Publish only from its reviewed,
merged commit when the owner authorizes release, then verify the actual
registry package and distribution tag. PR CI never publishes or auto-merges.
