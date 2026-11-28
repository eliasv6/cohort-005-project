import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type * as schema from "./schema";

export type Db = BetterSQLite3Database<typeof schema>;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The database or a transaction already open on it. A server function that
 * takes one opens its own transaction on it, which nests as a savepoint when it
 * is handed a transaction, so a caller can fold several actions into one.
 */
export type Queryable = Db | Tx;
