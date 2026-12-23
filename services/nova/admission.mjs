// Repo-local re-export. The installer copies the real shared module next to
// the daemon as admission.mjs so the installed layout has no relative path
// escaping /opt/chatmesh/computemesh.
export * from "../../lib/chatmesh/computemesh/admission.mjs";
