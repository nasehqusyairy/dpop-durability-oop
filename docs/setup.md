# Environment and Setup

## Experiment software

- Node.js 22 or newer.
- Docker Engine and Compose support.
- Redis image pinned by the frozen config.
- Linux environment used for the original runs: Ubuntu, kernel recorded in each run manifest.

Install Node dependencies (the project uses Node built-ins):

```bash
npm install
npm test
npm run commands -- validate
```

## Analysis environment

Python 3.10+ recommended.

```bash
python3 -m venv .venv-analysis
source .venv-analysis/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements-analysis.txt
jupyter lab
```

Open `analysis/statistical-analysis.ipynb`. Start Jupyter from the project root or the `analysis/` folder; the notebook discovers the project root by looking for the original run directories.

Do not run the experiment collection scripts unless you intend to conduct a new authorized collection. The current results are already present and the notebook does not start containers or rerun trials.

## F2 host prerequisites (LazyFS/FUSE)

F2 runs LazyFS directly on the Linux host; it is not launched from a Docker image. The F2 treatment expects a clean LazyFS checkout pinned to commit `b85ac4ba2a182e083e248a3af6a86b1045f4fbb0`, with the built executable at `lazyfs/build/lazyfs` inside that checkout. The default checkout path is `~/.local/src/lazyfs-0.3.1`. `preflight` and the trial protocol resolve `LAZYFS_SOURCE` to `~/.local/src/lazyfs-dpop-clean-shutdown` by default (the maintenance worktree used for this experiment); override it only if the checkout is elsewhere. Preflight verifies the commit, clean working tree, executable, `fusermount3`, `mountpoint`, and `/dev/fuse` before creating trial artifacts.

Required host components: FUSE 3 (`fusermount3`), `/dev/fuse`, `mountpoint`, `mkfifo`, Git, and the pinned LazyFS build. `lazyfs` does not need to be on `PATH`; the LazyFS instrument invokes the pinned binary by its full path. The LazyFS instrument mounts LazyFS with `allow_root` because the Docker daemon that bind-mounts the FUSE path runs as root. This option permits the mounting user and root (not every local user) to access the FUSE mount. On Ubuntu, `allow_root` is permitted for an unprivileged FUSE mount only when `user_allow_other` is enabled in `/etc/fuse.conf`; check that the line is present and uncommented. The mount point remains below the trial's mode-0700 run directory.

### Ubuntu AppArmor note

Some Ubuntu AppArmor profiles for `/usr/bin/fusermount3` intentionally omit `dac_override` and `setuid`. If the kernel audit log explicitly reports `apparmor="DENIED"` for profile `fusermount3` and those capabilities during the LazyFS mount, the host administrator may test a local profile override using `/etc/apparmor.d/local/fusermount3` (the main packaged profile includes this file). This grants those capabilities to the `fusermount3` profile generally, not only to this experiment, so apply it only after reviewing the security implications and remove it after the test if it is not needed by other workloads. Do not disable AppArmor globally. Prefer testing the FUSE `user_allow_other` prerequisite and `allow_root` mount option first; only add the capability override if the new mount attempt still produces the corresponding AppArmor denials and fails.

Example temporary override, only when the matching denials are present:

```bash
sudo install -d -m 0755 /etc/apparmor.d/local
printf '%s\n' 'capability dac_override,' 'capability setuid,' | sudo tee /etc/apparmor.d/local/fusermount3
sudo apparmor_parser -r /etc/apparmor.d/fusermount3
```

Rollback the local override:

```bash
sudo rm -f /etc/apparmor.d/local/fusermount3
sudo apparmor_parser -r /etc/apparmor.d/fusermount3
```

After any host-side change, run only the one-trial F2 smoke configuration and inspect its manifest, LazyFS stderr log, kernel audit log, and cleanup postconditions. Do not start confirmatory collection until the smoke run is `COMPLETE` and dataset validation passes.
