export type ComputeAdmissionInput = {
  connected?: boolean | null;
  lastHeartbeatAt?: number | null;
  now?: number | null;
  device?: {
    model?: unknown;
    device?: unknown;
    androidSdk?: unknown;
    phoneNodeId?: unknown;
  } | null;
  telemetry?: Record<string, unknown> | null;
  lastVerifiedWorkload?: {
    taskId?: string;
    workload?: string;
    completedAt?: number;
  } | null;
};

export type ComputeAdmissionResult = {
  admitted: boolean;
  state: "healthy" | "expired" | "unavailable" | "quarantined";
  reasons: string[];
  checkedAt: string;
  verifiedWorkload: string | null;
};

export const ADMISSION_DEFAULTS: {
  staleHeartbeatMs: number;
  verificationMaxAgeMs: number;
  minAndroidSdk: number;
};

export const ADMISSION_WORKLOADS: string[];

export function evaluateComputeAdmission(
  input: ComputeAdmissionInput | null | undefined,
  options?: Partial<typeof ADMISSION_DEFAULTS>,
): ComputeAdmissionResult;
