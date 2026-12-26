export class ParseError extends Error {
  readonly index: number;

  /** `withPosition: false` leaves "(at index)" out of the message, for errors about a whole part. */
  constructor(message: string, index: number, withPosition = true) {
    super(withPosition ? `${message} (at ${index})` : message);
    this.name = "ParseError";
    this.index = index;
  }
}
