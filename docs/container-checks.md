# Container checks

The Make/container convention follows `github-config-drift`. Each repository owns its implementation and CI. Make invokes every check in filesystem-isolated containers.

## Commands

`make check` is the required Make target. It runs the complete verification gate in containers and fails when a check fails. Additional targets are project-owned:

| Target       | Checks                                                                               |
| ------------ | ------------------------------------------------------------------------------------ |
| `make check` | Static checks, unit and protocol tests, markdownlint, ShellCheck and package dry run |
| `make lint`  | Static checks, markdownlint and ShellCheck                                           |
| `make test`  | Unit and protocol tests                                                              |
| `make build` | Package dry run                                                                      |

## CI

CI invokes the same Make targets with prebuilt images and frozen dependency locks, without building a custom image. The aggregate gate installs each image/lock combination once for its checks. Separate CI jobs may repeat setup.

| Tool                | Image                         |
| ------------------- | ----------------------------- |
| Node and npm checks | `node:22.24.0`                |
| Markdownlint        | `node:24.24.0`                |
| ShellCheck          | `koalaman/shellcheck:v0.12.0` |
| Docker in CI        | `29.10.2`                     |

## Isolation

The shared [stock helper](../tests/container/stock) copies selected public source into a read-only bind view. Checks that write use a writable container copy at `/work`; read-only checks mount the bind view there directly. Git metadata and credential-shaped files are excluded.

Checks use nonroot UID `19001` for container-only writes. With `STOCK_OUTPUT_DIR`, the helper creates missing output directories as the caller, refuses UID 0, and runs with the caller's UID/GID and matching tmpfs ownership so host-bound files stay caller-owned. Every check has temporary HOME and scratch storage, a read-only root filesystem, dropped capabilities and no privilege escalation. Defaults are four CPUs, 4 GiB memory, bounded processes and `nofile=256:256`. Set `CHECK_CPUS` on runners with fewer than four CPUs. Project resource settings may also adjust memory and scratch sizes. The check targets enable bridge networking for Node and Markdownlint containers. Read-only containers force no network, and the helper's default is no network.

Dependency installation uses `npm ci --maxsockets=1` to stay within the default `nofile=256:256` limit. All other isolation settings are unchanged.

Projects write ordinary build outputs. The shared helper also permits an explicit output-directory bind when a project needs files from a container. Without that bind, container artifacts are removed with the container and scratch cleanup.

## References

- [Makefile](../Makefile) and [root helper](../tests/container/check-stock)
- [Project checks](../tests/container/checks)
- [Markdown tool manifest](../tests/container/package.json) and [lockfile](../tests/container/package-lock.json)
