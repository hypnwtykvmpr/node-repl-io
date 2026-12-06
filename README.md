# node-repl-io

Use an MCP client to run persistent JavaScript and manage subprocess I/O. Connect over stdio as `node-repl`.

- Keep variables and loaded modules between JavaScript calls in the same session.
- Start commands and pipelines, read and write their streams, and check when output and cleanup finish.
- Use browser and desktop tools through the CUA SDK, installed as a dependency.

## Set up the server

Install Node.js 22.13 or newer, Corepack, and a Rust toolchain with the host build tools. Run this from the repository root.

```sh
npm run setup
```

Setup installs the locked dependencies, builds the native worker, and prints the MCP client configuration after the standard and managed entry points answer. See the [source setup guide](SETUP.md) and [server guide](packages/node-repl/README.md).

## Check changes

Run `npm run typecheck` for the package and `npm run typecheck:io --workspace=@qwen-code/node-repl-mcp` for the I/O tests and harness. To enable staged whitespace and format checks, run `git config --local core.hooksPath .githooks` in your clone.

## Provenance

The Node REPL MCP server comes from [Qwen Code](https://github.com/QwenLM/qwen-code), whose upstream snapshot for this release is [744a0f75](https://github.com/QwenLM/qwen-code/commit/744a0f75cb865c4901408424853e8b9ccf2644b6). hypnwtyk developed the managed I/O subsystem and native worker and adapted the REPL for this repository. See [NOTICE](NOTICE) for the change notices and [LICENSE](LICENSE) for the Apache 2.0 terms.
