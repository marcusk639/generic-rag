/** One named regex in a sensitive-data pattern set. */
export interface SensitivePattern {
  /** Emitted in scan results and audit logs. Stable: callers match on it. */
  label: string;
  regex: RegExp;
}
