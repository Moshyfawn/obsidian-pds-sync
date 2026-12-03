# Contributing

## Setup

You need [Bun](https://bun.sh) at the version in `package.json`.

```sh
bun ci
bun run dev
```

## Commits

Each commit message is one line: `<scope>: <description>`.

- The scope is the path the change lands in, such as `src/engine` or `manifest.json`. Join two with a comma, or use `all` for changes across the tree.
- The description is imperative and lowercase, with no trailing period.
- Keep the whole line under 76 characters, with no body.
