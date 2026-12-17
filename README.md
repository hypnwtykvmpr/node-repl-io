# node-repl-io

Run persistent JavaScript and manage subprocess I/O from an MCP client. You connect over stdio as `node-repl`.

- Keep variables and loaded modules between JavaScript calls in the same session.
- Start commands and pipelines, read and write their streams, and check when output and cleanup finish.
- Use browser and desktop tools through the CUA SDK, which is installed as a dependency.

## Install from this repository

This server installs from source. The npm package `@qwen-code/node-repl-mcp` belongs to the upstream Qwen project rather than this repository, so `npm install @qwen-code/node-repl-mcp` gives you upstream's server, not this one.

You need Node.js 22.13 or newer (Node 26 is the tested baseline), Corepack, a Rust toolchain from [rustup](https://rustup.rs), and the host's C build tools. Node 25 and later no longer include Corepack; install it with `npm install -g corepack`. Setup fetches packages, crates and the CUA desktop runtime, so it needs network access.

```sh
git clone https://github.com/hypnwtykvmpr/node-repl-io.git
cd node-repl-io
npm run setup
```

Setup installs the locked dependencies, builds the native worker, checks both entry points, and prints one client configuration. If a local hub answers as `node-repl`, setup points the client there. Run `npm run doctor` to check the local build. See the [source setup guide](SETUP.md) for shared hubs, client settings, upgrades and removal. The [server guide](packages/node-repl/README.md) describes the tools.

## Supported hosts

Release qualification for managed I/O covers Windows x64 and macOS on Apple silicon. CI builds and tests Linux x64 and arm64, Windows arm64 and macOS on Intel as well, and those builds report `development-unqualified` in `io_capabilities`. On the two Linux targets the workflow compiles the native worker and runs the typecheck, unit, cargo, io and io-probe lanes on hosted machines, but no physical release target ever exercises them, so Linux is development-unqualified and not release-qualified. The standard JavaScript server runs wherever Node.js does.

## Check changes

`npm run typecheck` covers the package, and `npm run typecheck:io --workspace=@qwen-code/node-repl-mcp` covers the I/O tests and harness. Run `git config --local core.hooksPath .githooks` in your clone to switch on the staged whitespace, format and encoding checks.

A managed server admits up to 16 sessions by default. Code-only sessions expire after 10 minutes of inactivity. See [Several agents on one machine](SETUP.md#several-agents-on-one-machine) for settings and capacity diagnostics.

## Provenance

The Node REPL MCP server comes from Qwen Code, and upstream now develops it in [QwenLM/open-computer-use](https://github.com/QwenLM/open-computer-use). This release incorporates the Node REPL changes from upstream version 0.29.0 ([dd5eeb97](https://github.com/QwenLM/open-computer-use/commit/dd5eeb971b21f86d328b04fa573ff3b9d5a85f80)) and builds on the [Qwen Code](https://github.com/QwenLM/qwen-code) snapshot [744a0f75](https://github.com/QwenLM/qwen-code/commit/744a0f75cb865c4901408424853e8b9ccf2644b6). hypnwtyk developed the managed I/O subsystem and native worker, and adapted the REPL for this repository. We check upstream for changes before each release. Change notices are in [NOTICE](NOTICE), and the Apache 2.0 terms are in [LICENSE](LICENSE).
