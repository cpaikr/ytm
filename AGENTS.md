# Working on YTM

Read [SPEC.md](SPEC.md) for public behavior and [ARCHITECTURE.md](ARCHITECTURE.md)
for implementation boundaries. Track outstanding verification in [ROADMAP.md](ROADMAP.md).

- Keep KIS-NET matrix data and US Treasury daily par curves distinct. Check
  changes against the corresponding source contract in
  `contracts/kisnet/openapi.yaml` or `contracts/treasury/openapi.yaml`.
- Implement shared HTTP, parsing and domain behavior in `crates/ytm-core`.
  Check affected CLI, Rust, Node and Python surfaces together. The Node package
  does not distribute the CLI.
- Edit the skill in `skills/kisnet-ytm/SKILL.md` and its adjacent resources.
  Keep examples consistent with the CLI and SDK interfaces.

## Verification

Start with the regression test closest to the change. For the full local gate,
follow the setup in [README.md](README.md), run `bun install --frozen-lockfile`
and `bun run validate`. Record any platform or toolchain gaps. Keep live source
checks separate from fixture results. Follow [docs/release.md](docs/release.md)
for release work.
