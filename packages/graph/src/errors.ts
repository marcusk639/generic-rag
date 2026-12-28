/** A document graph the engine's validation rejected; nothing was written. */
export class InvalidDocumentGraphError extends Error {
  readonly errors: string[];

  constructor(errors: string[]) {
    const shown = errors.slice(0, 5).join("; ");
    const more = errors.length > 5 ? ` (+${errors.length - 5} more)` : "";
    super(`invalid document graph: ${shown}${more}`);
    this.name = "InvalidDocumentGraphError";
    this.errors = errors;
  }
}
