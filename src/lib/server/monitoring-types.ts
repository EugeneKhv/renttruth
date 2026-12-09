export type QueueMetric = {
  metric: string;
  total: string;
  oldest_at: Date | null;
  undated: string;
  observed_at: Date;
};

export type HealthState = "healthy" | "warning" | "unavailable" | "not_configured" | "not_verified" | "stale";

export type HealthObservation = {
  component: string;
  state: HealthState;
  observed_at: Date | null;
  last_success_at: Date | null;
  delayed: string | null;
  failed: string | null;
  pending: string | null;
  wal_configured: boolean | null;
};
