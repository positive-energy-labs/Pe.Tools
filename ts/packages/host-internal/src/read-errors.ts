import { Schema } from "effect";

const fields = { message: Schema.String, status: Schema.Number, problem: Schema.String };
export class ReadBusy extends Schema.TaggedError<ReadBusy>()("ReadBusy", fields) {}
export class ReadRetiring extends Schema.TaggedError<ReadRetiring>()("ReadRetiring", fields) {}
export class InvalidRead extends Schema.TaggedError<InvalidRead>()("InvalidRequest", {
  ...fields,
  /** A read raced past its retries: the `seq` it read at and the deps it took, to re-read on. */
  read: Schema.optionalKey(
    Schema.Struct({ seq: Schema.Number, deps: Schema.Array(Schema.String) }),
  ),
}) {}
