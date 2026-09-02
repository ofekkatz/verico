# Node release publication contract

The provider download API reads a v2 release index from the configured R2 binding and verifies both the snapshot and every entry against a separately configured public threshold root. It never creates an unsigned development fallback.

Production bindings:

```text
VERICO_NODE_RELEASE_INDEX_KEY=releases/stable/index.json
VERICO_NODE_RELEASE_ROOT_JSON=<public trusted-root JSON>
VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE=<newest reviewed sequence for a fresh database>
```

`VERICO_NODE_RELEASES_JSON` remains an inline development transport for the complete strict v2 index, not a production signing bypass. Legacy arrays and indexes with missing/extra fields are rejected. The public coordinator accepts only x86-64 Windows targets and requires two distinct valid ECDSA P-256 signatures on both the index and each entry, supported protocol/agent versions, exact artifact/SBOM/provenance digests, finite-lived metadata, and `automatic_update: false`. Reusing one sequence for any different canonical signed field (including evidence URLs or source commits) poisons that target. Invalid configuration returns a fail-closed 503 response.

Linux remains unconditionally absent from the public v2 index. A direct `.deb` and threshold sidecar are useful evidence but are not an OS-enforced Debian publisher trust path. Public Linux support requires a future reviewed contract that binds a signed APT repository, archive-key fingerprint, authenticated bootstrap, and repository installation instructions; it cannot be enabled with a boolean release flag.

Entries are grouped by channel/platform/architecture. The highest sequence wins regardless of input order. Two distinct canonical signed payloads at the same highest sequence are treated as equivocation and remove that target entirely. After cryptographic verification, D1 atomically stores the highest index sequence and canonical snapshot digest. A lower snapshot or same-sequence equivocation is rejected on every later request. `VERICO_NODE_RELEASE_MINIMUM_INDEX_SEQUENCE` is mandatory in production; seed it to the newest reviewed sequence when initializing a fresh database. The release job checks the current signed index before publishing and uploads the new signed index only after every immutable object exists.

The build, KMS ceremony, required secrets, incident procedure, and Linux APT trust boundary live in `verico-onboard/RELEASE_SECURITY.md`. In particular, do not expose the Linux `.deb` as an OS-trusted public install until a signed APT repository is connected.
