# Clayd for Linux (x64)

This bundle contains a self-contained `clayd` executable (Python is bundled),
the Node tunnel engine, and the demo site. Node.js 18+ is required at runtime.

## Requirements

- Linux x64 with glibc 2.31+ (Ubuntu 20.04+, Debian 11+, Fedora 33+)
- Node.js 18 or newer on `PATH` (`node` or `nodejs`)

Ubuntu / Debian:

```bash
sudo apt update && sudo apt install -y nodejs
node --version   # must be v18 or newer
```

If your distro ships an older Node, use NodeSource or nvm.

## Install

```bash
tar -xzf clayd-linux-x64-1.0.0.tar.gz
cd clayd-linux-x64-1.0.0
./install.sh                 # links clayd into ~/.local/bin
```

Or run it in place:

```bash
./clayd --help
```

## Use

```bash
clayd setup                  # relay URL + paste your signed API key
clayd status                 # relay, account, key expiry, tunnels
python3 test.py              # demo site on http://localhost:8080
clayd -i localhost:8080 -o -n myapp
```

The public URL is printed by the CLI, for example:

```text
https://clayd-rust.vercel.app/api/tunnel/myapp/
```

## Notes

- Keys are stored in `~/.clayd/clayd.db` with `0600` permissions.
- There is no registration. Activate an existing key at `/login` or with
  `clayd activate`.
- `clayd dashboard` opens the hosted dashboard; `clayd dashboard --local`
  starts the legacy local dashboard.
- Stop a tunnel with Ctrl+C, or from the dashboard.
