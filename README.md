# SSH Host Thumbnails

VS Code extension that reads hosts from `~/.ssh/config`, shows them as thumbnails, and connects the current VS Code window to the selected host through Remote-SSH.

## Usage

1. Install the recommended VS Code extension `ms-vscode-remote.remote-ssh`.
2. Run `npm install`.
3. Press `F5` in VS Code to launch the extension host.
4. Open the `SSH Hosts` activity bar view or run `SSH Hosts: Show Thumbnails`.
5. Click `Connect` on a host card.

## Settings

- `sshHostThumbnails.configPath`: SSH config path, default `~/.ssh/config`.
- `sshHostThumbnails.remotePath`: remote folder opened on connect, default `/`.
- `sshHostThumbnails.excludeWildcardHosts`: hides wildcard host entries, default `true`.

The parser supports regular `Host` blocks and basic `Include` directives.
