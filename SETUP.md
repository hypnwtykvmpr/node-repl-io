# Source setup

## Prerequisites

- Node.js 22.13 or newer, with Node 26 as the tested baseline. On Windows, prefer Node 26: some Node 22 releases, 22.15 among them, give an open file a different identity than its path. The managed server checks this at startup and stops with a message asking for Node 26.
- Corepack. Node 25 and later no longer include it, so run `npm install -g corepack` there. On older Node, run `corepack enable` if it is turned off.
- The Rust toolchain from [rustup](https://rustup.rs) and the host's C build tools, to build the managed I/O bundle.
- Network access. Setup downloads the locked npm packages and crates, and the CUA SDK installer downloads its native desktop runtime. The installer checks that download against the checksums published with the same release.

Run setup and the server under the same user account. An elevated Windows shell is acceptable: the server creates its state directory owned by your account either way. If an older version left that directory owned by the Administrators group, the server refuses it. Setup repairs the ownership when it runs as administrator, and otherwise prints the single command that does.

## Install

Run this from the repository root:

```sh
npm run setup
```

Setup installs the locked dependencies and builds the REPL, native worker included. Before the offline compile, Cargo fetches the locked crates and reuses its build cache. If Cargo is unavailable, setup can check a complete build that already exists in this checkout. Rerunning setup is safe; the same locked versions are reinstalled, and whatever changed is rebuilt.

When setup finishes, it prints an MCP configuration. Add `--client <name>` to receive that configuration in a particular client's format: `claude`, `cursor`, `codex`, `vscode`, `qwen` or `crush`. Setup checks both server entry points and leaves your client settings untouched.

Setup prints one entry. It verifies a hub when the MCP initialize reply identifies the server as `node-repl`. Setup takes the address from `--hub <url>`, then `NODE_REPL_IO_HUB_URL`, then `http://127.0.0.1:8790/servers/node-repl/mcp`. You can give the base URL or the full MCP route. If a hub named by `--hub` or `NODE_REPL_IO_HUB_URL` cannot be verified, setup still prints that hub entry and gives you the doctor command to check it. If automatic discovery finds no verified hub and you have not named one, setup prints a local stdio entry.

Use HTTPS for a remote hub, or reach it through a loopback tunnel. Plain HTTP outside loopback requires `--allow-remote-hub` and sends code and results in cleartext. Pass `--local` to request a separate local server. Beside a verified loopback hub, setup gives that entry its own `NODE_REPL_IO_STATE_DIR` unless you explicitly set one.

Local entries for Codex, Qwen and VS Code specify the repository as the working directory. Generic stdio entries include it too. Claude Code, Cursor and Crush entries rely on the client's launch directory. To use your project's modules, pass its absolute path as `cwd` to `session_open`, then send the returned handle with `js`. To use those modules from the default session, set `QWEN_NODE_REPL_MODULE_DIRS` to the project's `node_modules` path in the server environment.

## Check the installation

```sh
npm run doctor
```

The doctor gives three separate results.

- Registration lists the client config files it examined, the `node-repl` entries it found, and files it could not read.
- Local proof starts the built server with throwaway state and checks the exact output of a code-only `js` call. The report names the entry point and the build it observed.
- Route proof stays unverified unless you supply `--route <url>`. A route that answers for another server fails the check.

To include a hub registration, point the doctor at its `servers.json` with `npm run doctor -- --hub-servers <path>`, or set `NODE_REPL_HUB_SERVERS`. The doctor reads only the hub config you name and leaves that file untouched. On Windows it reports state-directory ownership as unobserved because it cannot query the owner.

Run the flag examples from the source checkout. For JSON, run `npm run doctor -- --json` there.

Inside a client, `js` works straight away with only `code`. For the backend, the live features and the same build identity, call `io_capabilities`.

## Several agents on one machine

Run one server per machine and let every agent connect to it. A local MCP hub that starts the server once and gives each client an HTTP or SSE address serves this purpose well. Run `npm run setup -- --hub <url>` to print client entries that point at the hub instead of starting their own server. Agents on another machine can use that hub too, through an SSH tunnel for example; their cells then run on the machine that hosts the server.

Behind a hub, each agent should get its own default session. The hub writes an opaque per-client token into `_meta["node-repl/client"]` on every forwarded call and overwrites any value the caller sent. Until your hub stamps that token, agents behind it share one default session. Once stamping is in place, start the server with `NODE_REPL_IO_REQUIRE_CLIENT_KEY=1`. Calls that need an implicit default session then require the token. A single client on direct stdio needs neither setting.

Set `NODE_REPL_IO_MAX_SESSIONS` in the managed server’s environment to change its session limit. The default is 16 and the allowed range is 1 to 32. `NODE_REPL_IO_DEFAULT_SESSION_IDLE_MS` controls how long a code-only session can sit idle. The default is 600000 ms (10 minutes) and the allowed range is 60000 to 3600000 ms. Use decimal digits without spaces or leading zeroes. Sessions opened with `session_open` still have a one-hour idle window. A connection close retires the implicit sessions on that connection. If the hub keeps its downstream connection open when one client leaves, that client’s default expires by the idle setting.

Use `io_capabilities` or `npm run doctor -- --route <url>` to see the settings the broker is using and where they came from. When a session call reaches the limit, its reply lists the holders and gives the next step. Expiry frees a slot after cleanup finishes.

The broker retains up to 64 pending dispatch contexts plus each configured session's JavaScript quota. With the defaults of one concurrent and eight queued calls per session, that comes to 208 contexts for 16 sessions, or 352 at the 32-session maximum. Contexts hold the original tool arguments until the reply arrives or the broker evicts them. At the maximum source length of 4,194,304 UTF-16 code units per cell and two bytes per code unit, 352 source strings alone can occupy 2.75 GiB. This setting limits the number of entries. Memory use depends on their contents.

Two managed servers must not share a state directory. If a second server has to run on the same machine, give it its own `NODE_REPL_IO_STATE_DIR`.

If the server disappears from a client, see [Troubleshoot a missing server](packages/node-repl/README.md#troubleshoot-a-missing-server).

### Operator actions

Use `session_list` with `allClients: true` to find session handles across clients. To close another client's session, pass its handle and `operator: true` to `session_close`. The server requires at least 10 minutes of inactivity and no active work.

Use `io_artifact_list` with `allClients: true` to find retained receipts across clients. To release another client's artifact, pass the receipt and `operator: true` to `io_artifact_release`. The owning session must have been idle for at least 10 minutes, and at least 10 minutes must have passed since the receipt was created or last read. If the refusal includes `retryAfterMs`, wait that long before trying again.

### Recover slots after a broker restart

Check `restartSessionCapacity` in `io_capabilities`, or run the doctor against the live hub route. If a broker restart left slots held, recover them from a built checkout on the machine that owns the state directory.

1. Stop the hub and broker. Keep them stopped until recovery is complete. Copy the admission journal (the journal.log file inside the state directory) byte for byte and keep it as a backup.
2. Confirm that the original broker, its kernels, and any process groups or jobs they owned have exited. Confirm that no dependent work is unresolved. Leave a slot held if you cannot establish these facts.
3. From the repository root, preview the recovery. Replace `8790` with the hub's local listening port and `journal-backup.log` with the path to your copy. Use `--state-dir` with the broker's actual state directory if your shell and the broker use different settings. Relative paths for `--backup` and `--state-dir` start from the directory where you ran npm.

   ```sh
   npm run recover-slots -- --backup "journal-backup.log" --hub-port 8790
   ```

   The preview lists matching restart-held sessions and reports the current and projected capacity. It checks that the port is offline, the state directory belongs to the current user, and the journal still matches the backup.

4. Use the same inputs with `--apply` and one `--session` per reviewed session ID. Replace `SESSION_ID` with the ID from the preview.

   ```sh
   npm run recover-slots -- --backup "journal-backup.log" --hub-port 8790 --session "SESSION_ID" --apply
   ```

5. Save the report with the backup. After restarting the broker, run the doctor or `io_capabilities` again and check that each released session freed one slot.

## Upgrade, roll back, remove

To upgrade, stop the clients or the hub that runs the server, run `git pull` and then `npm run setup`, and start them again. Finish or close open sessions first. The state directory keeps session records across restarts, and a restart while work is running leaves those records to be resolved by the new server.

To roll back, check out the previous commit or tag and run `npm run setup` again.

To remove the server, delete its entry from each client or the hub, delete the checkout, and delete the state directory. The doctor prints the state directory's location.

## Native support

Windows x64 and macOS on Apple silicon are release-qualified for managed I/O. Other native builds report `development-unqualified` in `io_capabilities`. Setup builds for the current host.

A build without the native bundle can run the standard JavaScript server. The [server guide](packages/node-repl/README.md#build-from-this-checkout) gives its build commands. Desktop setup and permissions are in the [server guide](packages/node-repl/README.md#browser-and-desktop-tools).

## Installing a packed tarball

If you install a packed tarball with npm instead of running setup, current npm blocks the CUA SDK's install script, and the desktop runtime is never downloaded. Approve that script with `npm install-scripts approve @qwen-code/cua-sdk` and reinstall. The doctor reports a missing desktop runtime.

---
