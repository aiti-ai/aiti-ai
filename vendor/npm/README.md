# vendor/npm

Third-party tarballs that no usable registry copy exists for; consumed by the
release workflows' shared build root (`--file "@aiti-ti/ddns=..."`).

First-party (@aiti-ai/*) tarballs lived here too — retired: the packages/-side
build now resolves through the shared build root's node_modules symlink, which
is materialized from freshly packed working-tree sources every release run
(static snapshots went stale the moment any consumer imported a new export).
