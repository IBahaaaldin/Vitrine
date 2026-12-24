/** Any error caused by the user's SQL or data, as opposed to a bug in the engine. */
export class SqlError extends Error {
  /** Character offset into the SQL text, when the error can be pinned to one. */
  readonly pos: number | undefined;

  constructor(message: string, pos?: number) {
    super(message);
    this.name = 'SqlError';
    this.pos = pos;
  }
}
