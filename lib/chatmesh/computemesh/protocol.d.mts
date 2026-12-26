export const PROTOCOL_NAME: string;
export const PROTOCOL_VERSION: number;
export const DEFAULT_REPLAY_TOLERANCE_MS: number;
export const MAX_ENVELOPE_BYTES: number;
export const MESSAGE_TYPES: string[];
export const WORKLOADS: string[];

export type Envelope = {
  v: number;
  type: string;
  id: string;
  ts: number;
  nodeId: string;
  nonce: string;
  enc: string;
  hmac: string;
};

export type VerifyResult =
  | { ok: true; payload: Record<string, unknown>; envelope: Envelope }
  | { ok: false; reason: string };

export function canonicalJson(value: unknown): string;
export function deriveTransportKey(secret: string): Buffer;
export function sealPayload(payload: unknown, secret: string): string;
export function openPayload(sealed: string, secret: string): unknown;
export function signEnvelope(envelope: Omit<Envelope, "hmac">, secret: string): string;
export function createEnvelope(input: {
  type: string;
  nodeId: string;
  payload?: unknown;
  secret: string;
  id?: string;
  now?: number;
}): Envelope;
export class ReplayWindow {
  constructor(toleranceMs?: number, maxEntries?: number);
  checkAndStore(nonce: string, at?: number): boolean;
  prune(now?: number): void;
}
export function verifyEnvelope(
  envelope: unknown,
  secret: string,
  options?: {
    now?: number;
    toleranceMs?: number;
    replayWindow?: ReplayWindow;
  },
): VerifyResult;
export function validateWorkloadPayload(
  workload: string,
  payload: unknown,
): { ok: true } | { ok: false; error: string };
export function validateTaskOffer(
  payload: unknown,
): { ok: true } | { ok: false; error: string };
