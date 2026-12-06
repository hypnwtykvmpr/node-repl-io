# Source setup

Install Node.js 22.13 or newer and Corepack. To build the managed I/O bundle, install the Rust toolchain through [rustup](https://rustup.rs) and the host's C build tools. Then run this command from the repository root.

```sh
npm run setup
```

Setup installs the locked dependencies and builds the REPL with its native worker. Cargo fetches the locked crates before the offline compile and reuses its build cache. If Cargo is unavailable, setup can check a complete build already in this checkout.

Copy the MCP configuration printed by the script into your client settings. Setup checks both server entry points and leaves your settings untouched. If another managed server already uses the default state directory, give the new server its own `NODE_REPL_IO_STATE_DIR`.

The published CUA SDK supplies browser and desktop tools. Its installer fetches the matching native desktop runtime into the SDK cache. The [server guide](packages/node-repl/README.md#browser-and-desktop-tools) covers desktop setup and permissions.

## Native support

Windows x64 and macOS arm64 are release-qualified for managed I/O. Other native builds report `development-unqualified` in `io_capabilities`. Setup builds for the current host.

A build without the native bundle can run the standard JavaScript server. The [server guide](packages/node-repl/README.md#build-from-this-checkout) gives its build commands.
