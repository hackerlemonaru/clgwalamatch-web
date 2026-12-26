// Repo-local re-export. The installer copies the real shared protocol module
// next to the daemon as protocol.mjs. This keeps daemon imports self-contained
// in /opt/chatmesh/computemesh on NOVA while tests still import the source.
export * from "../../lib/chatmesh/computemesh/protocol.mjs";
