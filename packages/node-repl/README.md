# Node REPL MCP server

This server keeps a persistent Node.js kernel running for an MCP client. Within a session, bindings, closures and loaded modules remain available from one call to the next. The checkout produces a standard REPL entry point and a separate entry point for managed process I/O.

## Build from this checkout

Follow the [source setup guide](https://github.com/hypnwtykvmpr/node-repl-io/blob/main/SETUP.md) to build the workspace and set up managed I/O. If you need only the standard JavaScript server, install Node.js 22.13 or later plus Corepack, then run these commands from the repository root:

```bash
corepack pnpm install --frozen-lockfile
npm run build
```

## Connect an MCP client

From the repository root, run `npm run setup` to build and check both entry points. Paste the registration it prints under the name `node-repl`. Pass `--client <name>` for a specific client format. Local entries use absolute paths and select the Rust backend. On `darwin-x64` and `linux-arm64`, they also identify the development native bundle.

### Use a packed tarball

In an npm project, install the tarball for your host. Use the filename of the archive you received.

```sh
npm install ./node-repl-mcp.tgz
```

Run `npx --no-install node-repl-mcp` for standard JavaScript, or `npx --no-install node-repl-io-experimental` for managed I/O with a compatible native bundle. For MCP stdio, set the client command to `npx` and the arguments to `--no-install` followed by the bin name. Launch it in the npm project where you installed the archive. See the [packed install instructions](https://github.com/hypnwtykvmpr/node-repl-io/blob/main/SETUP.md#installing-a-packed-tarball) if npm blocks the desktop dependency's install script.

For offline slot recovery from a packed install, run `npx --no-install node-repl-recover-slots --help`. Follow the [operator recovery steps](https://github.com/hypnwtykvmpr/node-repl-io/blob/main/SETUP.md#recover-slots-after-a-broker-restart) and use the packed command in place of `npm run recover-slots --`.

Restart the client after pasting. `js`, `js_reset` and the I/O tools should then be present. As upstream, `js` works straight away with only `code`. Call `io_capabilities` to see which backend and features are live. Native I/O is release-qualified on Windows x64 and macOS Apple silicon; Linux and Intel Mac builds remain development-unqualified, and `io_capabilities` reports that. Field details are in the tools' MCP schemas for the version you run. For the ordinary persistent-JavaScript server alone, use `dist/index.js`.

## Run JavaScript

- `js` requires only `code`. The standard server also accepts `title` and `timeout_ms`, with a default timeout of 120 seconds. The managed server also accepts `timeoutMs` as an alias for `timeout_ms` and defaults to 30 seconds.
- On the managed entry point, a call that omits `session` runs in your default session. The server opens that session on first use, and opens a new one if it has closed or expired; the reply in that case says earlier variables are gone. To get a separate, named workspace, pass a handle from `session_open`.
- The managed server accepts an optional `requestId`. If you omit it, the server assigns one and shows it in the reply footer. For replay, keep the same ID and arguments while the original request is retained. If a reset makes that request's generation stale, use `io_lookup` with the original ID to see the record. Use a fresh ID to start new work.
- `js_reset` takes no arguments. It discards your default session's bindings, and the next call starts a fresh kernel. With no default session it does nothing.
- For text, use `console.log()` or `nodeRepl.write(value)`; for images, use `nodeRepl.emitImage()`. A bare expression produces no output. Load a module with a dynamic `await import()`.
- Bare packages resolve from `<workspace>/node_modules` and from the module directories the host configures. The kernel caches package entry points. Local `.js` and `.mjs` modules reload on each execution.
- After a cancellation or a timeout, binding values usually return to their state at cell entry. Object mutations, file writes and other external effects can persist. If the host has to replace the kernel, it reports the lost bindings.

Imported modules and Node builtins run with the permissions of the host process. The VM isolates the JavaScript namespace. Use a trusted workspace, and watch for external effects before retrying a call.

## Manage process I/O

Open a session with `session_open`. Inspect the command plan with `io_explain`, then start work with `io_run`. Observe the resulting operation through `io_wait` or `io_status`. The operation handle is what identifies its streams for `io_read` and `io_write`.

Use `io_cancel` to request cancellation. Check exit, stream completion and cleanup separately. A request ID lets a retry refer to the original submission. Use a fresh ID for new work.

On Unix, kernel shutdown sends TERM to the kernel's process group while the kernel still owns it. Processes that stay in the group receive KILL if they ignore TERM. A child that leaves the group, such as one started detached, may outlive the kernel. Managed I/O gives you an operation handle and explicit cleanup status.

On Linux, discovery tests whether `sh` can execute a POSIX command. The inventory reports its version as `unversioned`.

## Browser and desktop tools

When the runtime is available, the standard server preloads `cua` on the first cell. Start with `await cua.getState()` to see the devices and controls the host reports. Browser automation uses Browser Use, while the CUA SDK provides the desktop tools. Host setup and permissions are covered in the [CUA Driver guide](https://github.com/QwenLM/open-computer-use/blob/dd5eeb971b21f86d328b04fa573ff3b9d5a85f80/packages/cua-driver/README.md).

The managed I/O server coordinates desktop access through a per-login lease. One participating session can hold the lease at a time. JavaScript cells on the standard server run outside this lease. Independent drivers imported directly by your code are unmanaged by the lease: it does not admit them, serialize them, or clean them up with the session.

On macOS, grant Accessibility and Screen Recording to the host macOS identifies, such as the terminal or MCP client. On Linux, start the server with the environment of the desktop session you intend to control. Common variables include `DISPLAY`, `XAUTHORITY`, `DBUS_SESSION_BUS_ADDRESS`, and `XDG_RUNTIME_DIR`. Read the driver's discovery result for the active display and the available controls.

The native agent cursor is enabled by default. On macOS, a local picture-in-picture preview also tracks the session's two most recently observed, authorized windows, and refreshes while JavaScript is idle. Add `--no-overlay` or `--no-pip` to the server arguments in the MCP configuration to disable either surface; the flags pass through to the kernel. A fresh kernel from `js_reset` retires the cursor and preview that kernel owns. Setting `"experimental_pip": false` in the driver's `~/.cua-driver/config.json`, with the other keys preserved, also disables the preview; restart the owning host after editing. The [CUA Driver guide](https://github.com/QwenLM/open-computer-use/blob/dd5eeb971b21f86d328b04fa573ff3b9d5a85f80/packages/cua-driver/README.md) documents these surfaces and their controls.

Use the stdio configuration above to run this checkout.

## Host settings

- `QWEN_NODE_REPL_ROOTS` adds readable roots. Use the host's path-list separator.
- `QWEN_NODE_REPL_MODULE_DIRS` adds host-configured `node_modules` directories and persists across reset.
- `QWEN_NODE_REPL_DEBUG` enables debug logging on stderr.
- `NODE_REPL_IO_STATE_DIR` sets the experimental server's state directory. Give each independent server its own location.
- `NODE_REPL_IO_REQUIRE_CLIENT_KEY=1` requires the hub's per-client token for calls that rely on an implicit default session. Set it once the hub stamps the token on forwarded calls.
- `NODE_REPL_IO_HUB_URL` tells setup where your local hub serves `node-repl`.
- The desktop runtime reads its own options from the server's environment: `CUA_DRIVER_RS_COORDINATE_SPACE` (with `CUA_DRIVER_RS_COORDINATE_SCALE`) and `MCP_MODEL_PAYLOAD_FILTER=1` are examples. The [CUA Driver guide](https://github.com/QwenLM/open-computer-use/blob/dd5eeb971b21f86d328b04fa573ff3b9d5a85f80/packages/cua-driver/README.md) describes them.

## Troubleshoot a missing server

If every server on one hub disappears at the same moment while the hub itself answers, the
client lost its connections when the hub restarted. A restart ends every MCP session held
against that hub; each client then waits before it tries again, and some back off for as long
as an hour. The server cannot clear that wait, so reconnect from the client side:

- Hermes: send `/reload mcp` in a chat.
- Claude Code: `/mcp`, then reconnect the server.
- Any other CLI: start a fresh session, or reconnect from its MCP settings.

From the repository root, run the doctor with the full MCP URL. This command works in PowerShell and Unix shells. Replace the example URL with your hub's route.

```sh
npm run doctor -- --route "http://127.0.0.1:8790/servers/node-repl/mcp"
```

If the route proof passes, reload MCP in the client. If it fails, check the full URL and the hub's `node-repl` registration, then run the doctor again.

## Check changes

Run setup first so the native bundle is provisioned. Then run these commands from `packages/node-repl`:

```bash
npm run typecheck
npm run typecheck:io
npm test
npm run test:io -- tests/io/contracts.test.ts
```

The last command checks the public I/O contract against the current harness. See the [repository overview](https://github.com/hypnwtykvmpr/node-repl-io#provenance) for the base revision and the changes this release carries.

When you write a test, never identify a released resource by a number the OS can reuse, such as a file descriptor, process ID or handle value; observe it through something you still own instead. Never take a timer firing as proof that time has passed; read the clock.

---
