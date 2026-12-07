export class ScopeUnavailableError extends Error {
  override readonly name = "ScopeUnavailableError";
  constructor(message = "Scope is no longer available") {
    super(message);
  }
}
