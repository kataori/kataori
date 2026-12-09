# Agent Working Guide

- Explain changes and results in Japanese. Preserve existing user changes and workspace boundaries.
- The root is a private Yarn workspace. Public packages are in `packages/db`, `packages/entity` and `packages/migration`. Entity and migration depend on db. Each package builds independently after db.
- Keep unit tests beside their source. Integration, package and type checks belong under `test/`. Use disposable databases for integration tests.
- Run `yarn build`, `yarn lint`, `yarn test:boundaries`, `yarn test:typecheck` and relevant tests. Run `yarn test:package` separately from other builds because prepack regenerates artifacts.
- Commit validated changes. Push only when requested. Never commit credentials.
